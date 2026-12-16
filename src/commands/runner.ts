// `review deliver` and `events ingest`: the seam delivery-kit's runner spawns from the
// coordinator-installed CLI. Each prints exactly one JSON line on stdout and exits 0 for every
// typed outcome, 2 for a usage error and 1 for an internal failure, which prints nothing on
// stdout and one `coordination-kit:` line on stderr.

import { realpathSync } from "node:fs";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../core/cli/io.ts";
import { type CliIdentity, cliMember, type ReviewResult } from "../core/cli/outcome.ts";
import { cliIdentity } from "../core/cli/version.ts";
import {
  appLayout,
  type GameLayout,
  type Layout,
  loadLayout,
  reviewScope,
  UnknownApp,
} from "../core/configuration/layout.ts";
import { publicRoleName } from "../registry/resolve.ts";
import { readRegistry } from "../registry/store.ts";
import { deliverReview, reviewDeliverLine } from "../review/deliver.ts";
import { showBrief } from "../review/storeBrief.ts";
import { ingestEvents, type IngestResult } from "../store/ingest.ts";
import { StoreError } from "../store/types.ts";
import { errorMessage, parseOptions, systemClock } from "./args.ts";
import { selectedGeneration } from "./store/selected.ts";

const TARGET_OPTIONS = {
  app: { type: "string" },
} as const;

export const REVIEW_DELIVER_OPTIONS = {
  ...TARGET_OPTIONS,
  slot: { type: "string" },
} as const;

export const EVENTS_INGEST_OPTIONS = TARGET_OPTIONS;

export const REVIEW_SHOW_OPTIONS = REVIEW_DELIVER_OPTIONS;

function reviewRoleDisplay(io: Io, layout: Layout): ((role: string) => string) | undefined {
  if (selectedGeneration(io)) {
    return undefined;
  }
  try {
    const registry = readRegistry(layout);
    return Object.values(registry.roles).some((role) => role.publicName)
      ? (role) => publicRoleName(registry, role)
      : undefined;
  } catch {
    // A receipt can still be read when the registry is unavailable.
    return undefined;
  }
}

/** Project the address in the generated delivery summary without modifying the receipt. */
function displayReviewResult(
  result: ReviewResult,
  publicName: ((role: string) => string) | undefined,
): ReviewResult {
  if (!publicName || result.status !== "delivered") {
    return result;
  }
  return {
    ...result,
    detail: result.detail.replace(
      /^(brief [\da-f-]{36} stored for )([\w./-]+)(: \d+ open, \d+ exceptions)$/u,
      (_whole, prefix: string, role: string, suffix: string) =>
        `${prefix}${publicName(role)}${suffix}`,
    ),
  };
}

class Usage extends Error {}

const RESERVED = {
  detail: "The journal is reserved for compaction. Retry after the reservation ends.",
  reason: "compaction-reserved",
  status: "deferred",
} as const;

/** An ISO 8601 instant with an explicit offset. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The slot start in epoch seconds: an ISO instant on a whole minute. */
function slotSeconds(text: string): number {
  const ms = ISO.test(text) ? Date.parse(text) : Number.NaN;
  if (!Number.isFinite(ms) || ms % 60_000 !== 0) {
    throw new Usage(
      "--slot must be an ISO 8601 minute start with an offset, such as 2026-11-18T15:30:00Z",
    );
  }
  return ms / 1000;
}

interface Context {
  readonly app: GameLayout;
  readonly cli: CliIdentity;
  readonly layout: Layout;
}

/** Resolve the exact app before touching runner state. */
function context(
  io: Io,
  root: string,
  appId: string | undefined,
  operation: "review" | "events",
): Context | number {
  try {
    if (
      appId === undefined &&
      io.inheritedWorkspaceRoot &&
      realpathSync(root) !== realpathSync(io.cwd)
    ) {
      io.err(
        "coordination-kit: inherited workspace differs from cwd. Supply --app or an explicit root.\n",
      );
      return EXIT_USAGE;
    }
    const layout = selectedGeneration(io)?.layout ?? loadLayout(root);
    const ids = Object.keys(layout.config.apps);
    const project = operation === "review" ? layout.project?.project.id : undefined;
    const selected = appId ?? project ?? (ids.length === 1 ? ids[0] : undefined);
    if (selected === undefined) {
      io.err("coordination-kit: --app is required without a unique configured scope\n");
      return EXIT_USAGE;
    }
    const app =
      operation === "review" ? reviewScope(layout, selected) : appLayout(layout, selected);
    return { app, cli: cliIdentity(io.entry), layout };
  } catch (error) {
    io.err(`coordination-kit: ${error instanceof StoreError ? error.code : errorMessage(error)}\n`);
    return error instanceof UnknownApp ? EXIT_USAGE : EXIT_INVALID;
  }
}

export const reviewDeliver: Handler = async (io, root, args) => {
  let values;
  let appId: string | undefined;
  let slot: number;
  try {
    ({ values } = parseOptions(REVIEW_DELIVER_OPTIONS, args));
    appId = values.app;
    if (values.slot === undefined) {
      throw new Usage("--slot is required");
    }
    slot = slotSeconds(values.slot);
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_USAGE;
  }
  const resolved = context(io, root, appId, "review");
  if (typeof resolved === "number") {
    return resolved;
  }
  // SIGTERM aborts the seam before the brief is stored.
  const controller = io.signal === undefined ? new AbortController() : undefined;
  const abort = (): void => controller?.abort();
  if (controller !== undefined) {
    process.once("SIGTERM", abort);
  }
  try {
    const admission = selectedGeneration(io);
    const result = await deliverReview(
      { clock: systemClock, env: io.env, ...(admission === undefined ? {} : { admission }) },
      resolved.layout,
      resolved.app,
      slot,
      io.signal ?? controller?.signal,
    );
    if (result === undefined) {
      io.err("coordination-kit: review deliver stopped before a result; no delivery claimed\n");
      return EXIT_INVALID;
    }
    const display = displayReviewResult(result, reviewRoleDisplay(io, resolved.layout));
    io.out(reviewDeliverLine(resolved.cli, resolved.app.id, values.slot, display));
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StoreError && error.code === RESERVED.reason) {
      io.out(reviewDeliverLine(resolved.cli, resolved.app.id, values.slot, RESERVED));
      return EXIT_OK;
    }
    io.err(`coordination-kit: review deliver failed: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  } finally {
    process.off("SIGTERM", abort);
  }
};

/** The one stdout line of `events ingest`: the seam keys plus the ingest counts. */
function eventsIngestLine(cli: CliIdentity, appId: string, result: IngestResult): string {
  return `${JSON.stringify(
    Object.fromEntries([
      ["schema", 1],
      ["kind", "events-ingest"],
      ["appId", appId],
      ["status", result.status],
      ["reason", result.reason],
      ["detail", result.detail],
      ["delivered", result.delivered],
      ["held", result.held],
      ["ingested", result.ingested],
      ["quarantined", result.quarantined],
      ["completed", result.completed],
      ["cli", cliMember(cli)],
    ]),
  )}\n`;
}

export const eventsIngest: Handler = async (io, root, args) => {
  let appId: string | undefined;
  try {
    appId = parseOptions(EVENTS_INGEST_OPTIONS, args).values.app;
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_USAGE;
  }
  const resolved = context(io, root, appId, "events");
  if (typeof resolved === "number") {
    return resolved;
  }
  try {
    const admission = selectedGeneration(io);
    const result = await ingestEvents(
      {
        clock: systemClock,
        env: io.env,
        layout: resolved.layout,
        ...(admission === undefined ? {} : { admission }),
      },
      resolved.app,
    );
    io.out(eventsIngestLine(resolved.cli, resolved.app.id, result));
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StoreError && error.code === RESERVED.reason) {
      io.out(
        eventsIngestLine(resolved.cli, resolved.app.id, {
          ...RESERVED,
          completed: 0,
          delivered: 0,
          held: 0,
          ingested: 0,
          quarantined: 0,
        }),
      );
      return EXIT_OK;
    }
    io.err(`coordination-kit: events ingest failed: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
};

/** `review show`: the recorded stored brief for a slot, or the latest, with its full detail. */
export const reviewShow: Handler = (io, root, args) => {
  let appId: string | undefined;
  let slot: number | undefined;
  try {
    const { values } = parseOptions(REVIEW_SHOW_OPTIONS, args);
    appId = values.app;
    slot = values.slot === undefined ? undefined : slotSeconds(values.slot);
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return Promise.resolve(EXIT_USAGE);
  }
  let layout: Layout;
  try {
    layout = selectedGeneration(io)?.layout ?? loadLayout(root);
    if (appId !== undefined) {
      reviewScope(layout, appId);
    }
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return Promise.resolve(error instanceof UnknownApp ? EXIT_USAGE : EXIT_INVALID);
  }
  try {
    const admission = selectedGeneration(io);
    const publicName = reviewRoleDisplay(io, layout);
    const brief = showBrief(
      { env: io.env, ...(admission === undefined ? {} : { admission }) },
      layout,
      {
        ...(appId === undefined ? {} : { game: appId }),
        ...(slot === undefined ? {} : { slot }),
      },
      publicName,
    );
    io.out(
      `${JSON.stringify(
        Object.fromEntries([
          ["schema", 1],
          ["kind", "review-show"],
          ["appId", brief.appId],
          ["slot", new Date(brief.slot * 1000).toISOString()],
          ["recipient", brief.recipient],
          ["messageId", brief.messageId],
          ["at", brief.at],
          ["result", displayReviewResult(brief.result, publicName)],
          ["counts", brief.counts],
          ["decisions", brief.decisions],
          ["native", brief.native],
          ["policyHolds", brief.policyHolds],
          ["readyHandoffs", brief.readyHandoffs],
          ["exceptions", brief.exceptions],
          ["open", brief.open],
          ["unread", brief.unread],
          ["body", brief.body],
        ]),
      )}\n`,
    );
    return Promise.resolve(EXIT_OK);
  } catch (error) {
    io.err(
      `coordination-kit: ${error instanceof StoreError ? error.code : "review show failed"}\n`,
    );
    return Promise.resolve(EXIT_INVALID);
  }
};
