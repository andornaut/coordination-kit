// Offline staging only. Run against immutable, detached source copies.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import type { ReviewResult } from "../src/core/cli/outcome.ts";
import {
  bindingFiles,
  checkoutIdentity,
  directoryId,
  fileDigest,
  regularBytes,
  verifiedCheckoutOrigin,
} from "../src/core/configuration/checkoutBinding.ts";
import type { Layout } from "../src/core/configuration/layout.ts";
import { isRecord } from "../src/core/encoding/pyjson.ts";
import { writeDurable, writeJsonDurable } from "../src/core/files/durable.ts";
import { ID_PATTERN } from "../src/core/validate.ts";
import { reviewBriefKey } from "../src/review/resultReceipt.ts";
import { READ_ONLY_CLOCK, Store } from "../src/store/db.ts";
import { canonicalJson, sha256 } from "../src/store/eventCodec.ts";
import type { CutoverReceipt } from "../src/store/files/authority.ts";
import {
  readFileCheckpointPreview,
  readFileCheckpointSource,
  selectedFileCheckpoint,
  sourceHead,
} from "../src/store/files/compaction/generationSource.ts";
import { CURSOR_FILE, LOG_FILE, readCursor } from "../src/store/ingest.ts";
import { planCanonicalAuthority } from "../src/store/maintenance/canonicalAuthority.ts";
import { convertBusLog } from "../src/store/maintenance/canonicalBusLog.ts";
import { stageCanonicalCheckpoint } from "../src/store/maintenance/canonicalCheckpoint.ts";
import { convertCanonicalHistory } from "../src/store/maintenance/canonicalConversion.ts";
import { planCanonicalRebind } from "../src/store/maintenance/canonicalRebind.ts";
import { proveCanonicalControlState } from "../src/store/maintenance/canonicalReplayProof.ts";
import type {
  VerifiedReviewEventMap,
  VerifiedReviewEvents,
} from "../src/store/maintenance/canonicalReview.ts";
import {
  type CanonicalStageFilesInput,
  planCanonicalStageFiles,
} from "../src/store/maintenance/canonicalStageFiles.ts";
import { derivedId } from "../src/store/messages/notices.ts";
import { DELIVERY_KIT_ACTOR } from "../src/store/sessions/identity.ts";
import { ensure, type StoredEvent, StoreError } from "../src/store/types.ts";
import { provePortableConversion } from "../src/work/conversionProof.ts";
import { localItems } from "../src/work/journal.ts";

const OLD_COMMIT = "8232cb80e1a66d3f8182472da6e31b96021f6639";
const OLD_VERSION = "17.0.2";
const STATE = ".coordination-kit";
const JOURNAL = join(STATE, "coordination");
const STAGED_RECEIPTS = "review-deliver";
const MANIFEST = "stage-manifest.json";
const PORTABLE = "portable-equivalence.json";
const CONTROL = "control-equivalence.json";
const AUTHORITY = join(STATE, "coordination-authority.json");
const WITNESS = join(JOURNAL, "source-fence.json");
const ROTATED = /^events\.\d{1,12}\.jsonl$/;
const SLOT_FILE = /^(0|[1-9]\d*)\.json$/;
const USAGE =
  "node scripts/stage-canonical.ts --old-source DIR --workspace DIR --destination NEW_DIR " +
  "--portable-scope FILE [--review-state DIR]";

interface Options {
  readonly oldSource: string;
  readonly workspace: string;
  readonly destination: string;
  readonly portableScope: string;
  readonly reviewState?: string;
}

interface PortableScope {
  readonly repository: string;
  readonly previous?: string;
  readonly tasks?: boolean;
  readonly roles?: readonly string[];
}

type OldLayoutModule = typeof import("../src/core/configuration/layout.ts");
type OldStateModule = typeof import("../src/core/configuration/stateRoot.ts");

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

/** A new output tree on a resolved parent, outside source roots and every Git checkout. */
export function stagingDestination(value: string, sourceRoots: readonly string[]): string {
  const path = resolve(value);
  const parent = realpathSync(dirname(path));
  const destination = resolve(parent, relative(dirname(path), path));
  ensure(
    !lstatSync(destination, { throwIfNoEntry: false }) &&
      sourceRoots.every((source) => !within(source, destination) && !within(destination, source)),
    "stage-destination-not-fresh",
  );
  for (let directory = parent; ; directory = dirname(directory)) {
    ensure(
      !lstatSync(join(directory, ".git"), { throwIfNoEntry: false }),
      "stage-destination-in-git",
    );
    if (directory === dirname(directory)) {
      return destination;
    }
  }
}

function json(path: string): unknown {
  ensure(lstatSync(path, { throwIfNoEntry: false })?.isFile(), "stage-source-file-invalid");
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new StoreError("stage-source-json-invalid");
  }
}

function files(path: string): string[] {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return [];
  }
  ensure(stat.isDirectory(), "stage-source-directory-invalid");
  return readdirSync(path).sort();
}

function sourceDirectory(root: string, path: string): void {
  ensure(within(root, path), "stage-source-directory-invalid");
  for (let directory = path; directory !== root; directory = dirname(directory)) {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    ensure(stat === undefined || stat.isDirectory(), "stage-source-directory-invalid");
  }
}

export function readReceiptSlots(path: string): ReadonlyMap<number, unknown> {
  const receipts = new Map<number, unknown>();
  for (const name of files(path)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const match = SLOT_FILE.exec(name);
    const slot = Number(match?.[1]);
    ensure(Number.isSafeInteger(slot), "stage-receipt-slot-invalid");
    receipts.set(slot, json(join(path, name)));
  }
  return receipts;
}

function oldCheckout(path: string): string {
  const root = realpathSync(path);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args],
      {
        env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  ensure(
    git("rev-parse", "--show-toplevel") === root &&
      git("rev-parse", "HEAD") === OLD_COMMIT &&
      git("status", "--porcelain", "--untracked-files=no") === "",
    "stage-old-source-mismatch",
  );
  const manifest = json(join(root, "package.json"));
  ensure(isRecord(manifest) && manifest.version === OLD_VERSION, "stage-old-version-mismatch");
  return root;
}

function deliveredBrief(event: StoredEvent, appId: string, slot: number): ReviewResult | undefined {
  const result = event.payload.result;
  if (
    event.kind !== "review.brief" ||
    event.key !== reviewBriefKey(appId, slot) ||
    event.actor.role !== DELIVERY_KIT_ACTOR.role ||
    event.actor.nativeId !== null ||
    event.actor.worker !== undefined ||
    event.payload.slot !== slot ||
    event.payload.messageId !== derivedId("review-brief", appId, slot) ||
    !isRecord(result) ||
    result.status !== "delivered" ||
    result.reason !== null ||
    typeof result.detail !== "string"
  ) {
    return undefined;
  }
  return { detail: result.detail, reason: null, status: "delivered" };
}

/** Derive receipt proof from the exact verified conversion, with no bare hash crosswalk. */
export function reviewEventMap(
  source: readonly StoredEvent[],
  converted: ReturnType<typeof convertCanonicalHistory>,
): VerifiedReviewEventMap {
  const apps = new Map<string, Map<number, VerifiedReviewEvents>>();
  for (const event of source) {
    const app = event.payload.game ?? event.payload.appId;
    const slot = event.payload.slot;
    if (
      event.kind !== "review.brief" ||
      typeof app !== "string" ||
      !ID_PATTERN.test(app) ||
      typeof slot !== "number" ||
      !Number.isSafeInteger(slot) ||
      slot < 0
    ) {
      continue;
    }
    const before = deliveredBrief(event, app, slot);
    const next = converted.entries[event.seq - 1]?.event;
    if (
      !before ||
      !next ||
      next.payload.appId !== app ||
      Object.hasOwn(next.payload, "game") ||
      next.seq !== event.seq ||
      converted.hashes.get(event.hash) !== next.hash
    ) {
      continue;
    }
    const after = deliveredBrief(next, app, slot);
    if (!after || before.detail !== after.detail) {
      continue;
    }
    const slots = apps.get(app) ?? new Map<number, VerifiedReviewEvents>();
    ensure(!slots.has(slot), "stage-review-event-collision");
    slots.set(slot, {
      old: { hash: event.hash, result: before },
      new: { hash: next.hash, result: after },
    });
    apps.set(app, slots);
  }
  return apps;
}

export function parsePortableScope(value: unknown): readonly PortableScope[] {
  ensure(Array.isArray(value) && value.length > 0, "stage-portable-scope-invalid");
  const names = new Set<string>();
  let taskScope = false;
  return value.map((entry: unknown) => {
    ensure(
      isRecord(entry) &&
        Object.keys(entry).every((key) =>
          ["repository", "previous", "tasks", "roles"].includes(key),
        ) &&
        typeof entry.repository === "string" &&
        ID_PATTERN.test(entry.repository) &&
        (entry.previous === undefined ||
          (typeof entry.previous === "string" && ID_PATTERN.test(entry.previous))) &&
        (entry.tasks === undefined || typeof entry.tasks === "boolean") &&
        (entry.roles === undefined ||
          (Array.isArray(entry.roles) &&
            entry.roles.every((role: unknown) => typeof role === "string"))),
      "stage-portable-scope-invalid",
    );
    for (const name of [entry.repository, entry.previous]) {
      if (name !== undefined) {
        ensure(!names.has(name), "stage-portable-scope-overlap");
        names.add(name);
      }
    }
    if (entry.tasks === true) {
      ensure(
        !taskScope && Array.isArray(entry.roles) && entry.roles.length > 0,
        "stage-portable-task-scope-invalid",
      );
      taskScope = true;
    }
    return entry as unknown as PortableScope;
  });
}

function portableProof(source: Store, target: Store, scope: readonly PortableScope[]) {
  const repositories = new Set(
    scope.flatMap(({ previous, repository }) => (previous ? [repository, previous] : [repository])),
  );
  for (const event of source.events()) {
    if (event.kind.startsWith("work.") && typeof event.payload.repository === "string") {
      ensure(repositories.has(event.payload.repository), "stage-portable-scope-incomplete");
    }
    if (event.kind.startsWith("project-task.")) {
      ensure(
        scope.some(({ tasks }) => tasks),
        "stage-portable-scope-incomplete",
      );
    }
  }
  return provePortableConversion(
    scope.map(({ previous, repository, roles, tasks }) => ({
      converted: localItems(target, repository, tasks === true, previous),
      repository,
      ...(roles === undefined ? {} : { roles }),
      source: localItems(source, repository, tasks === true, previous),
    })),
  );
}

function projection(path: string): Store {
  const selected = selectedFileCheckpoint(path, "inspect");
  ensure(selected !== undefined, "stage-checkpoint-selection-required");
  return Store.openFileProjection(READ_ONLY_CLOCK, path, { ...selected, records: () => [] });
}

function stageBus(bus: string, appId: string) {
  const names = files(bus).filter((name) => name === LOG_FILE || ROTATED.test(name));
  const cursorPath = join(bus, CURSOR_FILE);
  if (lstatSync(cursorPath, { throwIfNoEntry: false })) {
    ensure(
      lstatSync(cursorPath).isFile() && names.includes(LOG_FILE),
      "stage-bus-cursor-source-invalid",
    );
  }
  const cursor = readCursor(bus);
  return names.map((name) => {
    const path = join(bus, name);
    const stat = lstatSync(path);
    ensure(stat.isFile(), "stage-bus-log-source-invalid");
    return {
      name,
      ...convertBusLog(
        appId,
        readFileSync(path),
        { dev: stat.dev, inode: stat.ino },
        name === LOG_FILE ? cursor : undefined,
      ),
    };
  });
}

function writeJson(destination: string, path: string, value: unknown): void {
  const output = join(destination, path);
  mkdirSync(dirname(output), { mode: 0o700, recursive: true });
  writeJsonDurable(output, value, { exclusive: true });
}

function stageCheckoutBinding(
  destination: string,
  layout: Layout,
  external: string | null,
  prior: CutoverReceipt,
  marker: CutoverReceipt,
) {
  if (prior.root === layout.root) {
    ensure(verifiedCheckoutOrigin(layout) === undefined, "stage-rebind-unexpected");
    return undefined;
  }
  ensure(
    external !== null && verifiedCheckoutOrigin(layout) === prior.root,
    "stage-rebind-origin-unqualified",
  );
  const files = bindingFiles(layout, external, prior.id);
  const oldActive = regularBytes(files.active);
  const oldPrepared = regularBytes(files.prepared);
  ensure(oldActive && oldPrepared, "stage-rebind-predecessor");
  const identity = checkoutIdentity(layout, external);
  const journal = directoryId(join(destination, JOURNAL));
  ensure(
    journal.split(":")[0] === identity.journal.split(":")[0],
    "stage-rebind-journal-filesystem",
  );
  const binding = planCanonicalRebind(
    { active: oldActive, authority: prior, identity, prepared: oldPrepared },
    {
      authority: marker,
      configSha256: fileDigest(join(destination, "coordination-kit.json")),
      identity: {
        ...identity,
        authoritySha256: fileDigest(join(destination, AUTHORITY)),
        journal,
        sourceFenceSha256: fileDigest(join(destination, WITNESS)),
      },
      registrySha256: fileDigest(join(destination, STATE, "registry.json")),
      routeSha256: fileDigest(join(destination, STATE, "route.json")),
    },
  );
  const directory = "checkout-rebind";
  mkdirSync(join(destination, directory), { mode: 0o700 });
  const active = join(directory, "active.json");
  const prepared = join(directory, "prepared.json");
  writeDurable(join(destination, active), binding.active, { exclusive: true });
  writeDurable(join(destination, prepared), binding.prepared, { exclusive: true });
  return { active, journal, prepared, previousDigest: binding.previousDigest };
}

export async function stageCanonical(options: Options) {
  const oldRoot = oldCheckout(options.oldSource);
  const root = realpathSync(options.workspace);
  const oldLayout: OldLayoutModule = await import(
    pathToFileURL(join(oldRoot, "src/core/configuration/layout.ts")).href
  );
  const oldState: OldStateModule = await import(
    pathToFileURL(join(oldRoot, "src/core/configuration/stateRoot.ts")).href
  );
  sourceDirectory(root, join(root, STATE));
  json(join(root, "coordination-kit.json"));
  const layout = oldLayout.loadLayout(root);
  ensure(
    layout.mode === "app" && layout.varDir === join(root, STATE),
    "stage-workspace-layout-invalid",
  );
  const pointer = join(layout.varDir, "work-protocol.json");
  if (lstatSync(pointer, { throwIfNoEntry: false })) {
    json(pointer);
  }
  const configuredExternal = oldState.configuredStateRoot(layout);
  ensure(
    configuredExternal === null || options.reviewState !== undefined,
    "stage-review-state-required",
  );
  const reviewState =
    options.reviewState === undefined ? layout.varDir : realpathSync(options.reviewState);
  ensure(
    configuredExternal === null || reviewState !== resolve(configuredExternal),
    "stage-detached-review-state-required",
  );
  const rawConfig = json(layout.configFile);
  const rawRegistry = json(layout.registryFile) as CanonicalStageFilesInput["registry"];
  ensure(isRecord(rawRegistry) && isRecord(rawRegistry.roles), "stage-source-registry-invalid");
  const apps = Object.keys(layout.config.apps);
  const repositories = [
    ...apps.map((appId) => oldLayout.appLayout(layout, appId).repo),
    ...Object.values(layout.config.kits).map(({ path }) => resolve(root, path)),
    ...Object.values(rawRegistry.roles).map(({ worktree }) => resolve(root, worktree)),
  ];
  const destination = stagingDestination(options.destination, [
    oldRoot,
    root,
    reviewState,
    ...repositories.map((path) =>
      lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : path,
    ),
  ]);
  const route = json(layout.routeFile);
  ensure(isRecord(route) && typeof route.host === "string", "stage-source-route-invalid");
  const inputs = apps.map((appId) => {
    const { busDir } = oldLayout.appLayout(layout, appId);
    sourceDirectory(root, join(busDir, "unblock", STAGED_RECEIPTS));
    sourceDirectory(reviewState, join(reviewState, STAGED_RECEIPTS, appId));
    return {
      appId,
      buses: stageBus(busDir, appId),
      current: readReceiptSlots(join(reviewState, STAGED_RECEIPTS, appId)),
      former: readReceiptSlots(join(busDir, "unblock", STAGED_RECEIPTS)),
    };
  });
  const sourcePath = join(root, JOURNAL);
  sourceDirectory(root, sourcePath);
  const oldAuthority: typeof import("../src/store/files/authority.ts") = await import(
    pathToFileURL(join(oldRoot, "src/store/files/authority.ts")).href
  );
  const authority = oldAuthority.restoredAuthority(layout);
  ensure(authority.path === sourcePath, "stage-source-authority-mismatch");
  const snapshot = readFileCheckpointPreview(sourcePath);
  const source = readFileCheckpointSource(sourcePath);
  const expectedHead = sourceHead(snapshot.source);
  ensure(
    canonicalJson(sourceHead(source)) === canonicalJson(expectedHead),
    "stage-checkpoint-head-changed",
  );
  const converted = convertCanonicalHistory(source);
  const scope = parsePortableScope(json(options.portableScope));
  const plan = planCanonicalStageFiles({
    config: rawConfig,
    currentReceipts: new Map(inputs.map(({ appId, current }) => [appId, current])),
    formerReceipts: new Map(inputs.map(({ appId, former }) => [appId, former])),
    host: {
      appId: route.host,
      deliveryConfig: json(oldLayout.appLayout(layout, route.host).configFile),
    },
    registry: rawRegistry,
    route,
    verifiedEvents: reviewEventMap(source.events, converted),
  });

  mkdirSync(destination, { mode: 0o700 });
  mkdirSync(join(destination, STATE), { mode: 0o700 });
  const checkpoint = stageCanonicalCheckpoint(
    join(destination, JOURNAL),
    source,
    converted,
    plan.registry.revision,
  );
  const oldCheckpoint: typeof import("../src/store/files/compaction/generationSource.ts") =
    await import(
      pathToFileURL(join(oldRoot, "src/store/files/compaction/generationSource.ts")).href
    );
  const oldDb: typeof import("../src/store/db.ts") = await import(
    pathToFileURL(join(oldRoot, "src/store/db.ts")).href
  );
  const selectedBefore = oldCheckpoint.selectedFileCheckpoint(sourcePath, "inspect");
  ensure(selectedBefore !== undefined, "stage-source-selection-required");
  const before = oldDb.Store.openFileProjection(oldDb.READ_ONLY_CLOCK, sourcePath, {
    ...selectedBefore,
    records: () => [],
  });
  try {
    const after = projection(join(destination, JOURNAL));
    try {
      ensure(
        before.head().hash === source.events.at(-1)?.hash &&
          after.head().hash === checkpoint.head.hash,
        "stage-checkpoint-head-changed",
      );
      writeJson(destination, PORTABLE, portableProof(before, after, scope));
      writeJson(destination, CONTROL, proveCanonicalControlState(before, after));
    } finally {
      after.close();
    }
  } finally {
    before.close();
  }
  const binding = planCanonicalAuthority(authority.receipt, {
    hashMap: converted.hashes,
    selection: checkpoint,
  });
  ensure(
    converted.entries[binding.marker.head.seq - 1]?.event.hash === binding.marker.head.hash,
    "stage-authority-anchor-mismatch",
  );
  writeJson(destination, AUTHORITY, binding.marker);
  writeJson(destination, WITNESS, binding.witness);
  writeJson(destination, "coordination-kit.json", plan.config);
  writeJson(destination, join(STATE, "registry.json"), plan.registry);
  writeJson(destination, join(STATE, "route.json"), plan.route);
  for (const [appId, receipts] of plan.receipts) {
    for (const [slot, receipt] of receipts) {
      writeJson(destination, join(STAGED_RECEIPTS, appId, `${slot}.json`), receipt);
    }
  }

  const buses = inputs.flatMap(({ appId, buses: logs }) =>
    logs.map(({ name, bytes, cursor }) => {
      const directory = join(plan.config.appStateRoot ?? STATE, "apps", appId, "bus");
      const path = join(directory, name);
      mkdirSync(join(destination, directory), { mode: 0o700, recursive: true });
      writeDurable(join(destination, path), bytes, { exclusive: true });
      const cursorPlan =
        cursor === undefined ? undefined : join(directory, "events.cursor.plan.json");
      if (cursorPlan !== undefined) {
        writeJson(destination, cursorPlan, cursor);
      }
      return {
        appId,
        byteLength: bytes.length,
        ...(cursorPlan === undefined ? {} : { cursorPlan }),
        path,
        sha256: sha256(bytes),
      };
    }),
  );
  const rebind = stageCheckoutBinding(
    destination,
    layout,
    configuredExternal,
    authority.receipt,
    binding.marker,
  );
  snapshot.assertCurrent();
  for (const [path, original] of [
    [layout.configFile, rawConfig],
    [layout.registryFile, rawRegistry],
    [layout.routeFile, route],
  ] as const) {
    ensure(canonicalJson(json(path)) === canonicalJson(original), "stage-source-config-changed");
  }
  // Publish this marker last. An output directory without it is incomplete.
  const manifest = {
    authority: AUTHORITY,
    buses,
    checkpoint: { path: JOURNAL, selection: checkpoint },
    config: "coordination-kit.json",
    controlEquivalence: CONTROL,
    oldSource: { commit: OLD_COMMIT, version: OLD_VERSION },
    portableEquivalence: PORTABLE,
    receipts: STAGED_RECEIPTS,
    ...(rebind === undefined ? {} : { rebind }),
    registry: join(STATE, "registry.json"),
    route: join(STATE, "route.json"),
    schema: 1,
    sourceHead: expectedHead,
    witness: WITNESS,
  };
  writeJson(destination, MANIFEST, manifest);
  return MANIFEST;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        destination: { type: "string" },
        help: { type: "boolean" },
        "old-source": { type: "string" },
        "portable-scope": { type: "string" },
        "review-state": { type: "string" },
        workspace: { type: "string" },
      },
    });
    if (values.help) {
      process.stdout.write(`${USAGE}\n`);
    } else {
      const {
        destination,
        workspace,
        "old-source": oldSource,
        "portable-scope": portableScope,
        "review-state": reviewState,
      } = values;
      ensure(destination && workspace && oldSource && portableScope, "stage-options-required");
      const path = await stageCanonical({
        destination,
        oldSource,
        portableScope,
        ...(reviewState === undefined ? {} : { reviewState }),
        workspace,
      });
      process.stdout.write(`${path}\n`);
    }
  } catch (error) {
    // Inputs and converter errors can contain private text. Expose only machine codes.
    const code =
      error instanceof StoreError && /^[a-z0-9-]+$/.test(error.code)
        ? error.code
        : "stage-input-or-io-invalid";
    process.stderr.write(`stage-canonical: ${code}\n`);
    process.exitCode = 1;
  }
}
