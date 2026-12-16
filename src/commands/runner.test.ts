import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../core/cli/io.ts";
import { REASON_TOKENS } from "../core/cli/outcome.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CLOCK, TEST_GIT, writeFixtureJson } from "../core/testFixtures.ts";
import { createRegistry } from "../registry/index.ts";
import { type ClaudeFixture, claudeFixture, GAME, RECIPIENT, SLOT } from "../review/fixtures.ts";
import { reviewResultsDir } from "../review/resultReceipt.ts";
import { showBrief } from "../review/storeBrief.ts";
import { Store } from "../store/db.ts";
import { DELIVERY_KIT_ACTOR } from "../store/sessions/identity.ts";
import type { JsonObject } from "../store/types.ts";
import { cursorDigest } from "./store/historyReset.ts";

const ISO = new Date(SLOT * 1000).toISOString();

function useEnv(fixture: ClaudeFixture): void {
  for (const [key, value] of Object.entries(fixture.env)) {
    vi.stubEnv(key, value ?? "");
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function run(
  root: string | undefined,
  argv: readonly string[],
  extra: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<Run> {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: "/nonexistent",
      env: {},
      err: (text) => (err += text),
      out: (text) => (out += text),
      ...extra,
    },
    root === undefined ? argv : ["--root", root, ...argv],
  );
  return { code, err, out };
}

/** The one stdout line, parsed; fails unless stdout is exactly one JSON line. */
function line(result: Run): Record<string, unknown> {
  expect(result.out.endsWith("\n")).toBe(true);
  expect(result.out.slice(0, -1)).not.toContain("\n");
  return JSON.parse(result.out) as Record<string, unknown>;
}

function deliver(fixture: ClaudeFixture, slot = ISO, ...extra: string[]): Promise<Run> {
  return run(fixture.layout.root, ["review", "deliver", "--app", GAME, "--slot", slot, ...extra]);
}

describe("help", () => {
  it("lists the seam commands and no retired command", async () => {
    const root = claudeFixture().layout.root;
    const results = await Promise.all(
      [[], ["review"], ["events"], ["store"]].map((topic) => run(root, [...topic, "--help"])),
    );
    const help = results.map(({ out }) => out).join("\n");
    expect(help).toContain("review deliver [--app ID] --slot ISO_TIMESTAMP\n");
    expect(help).toContain("events ingest [--app ID]\n");
    expect(help).toContain("store retire [--dry-run]");
    for (const retired of [
      "events flush",
      "message send",
      "protocol status",
      "ledger intake",
      "inbox snapshot",
      "--input-file",
      "--capture",
      "--game",
    ]) {
      expect(help).not.toContain(retired);
    }
    expect(help).toContain("--version --json");
  });
});

describe("review deliver", () => {
  it("exits 2 for usage errors and 1 for internal failures, with nothing on stdout", async () => {
    const fixture = claudeFixture();
    useEnv(fixture);
    const root = fixture.layout.root;
    for (const argv of [
      ["review", "deliver", "--app", GAME],
      ["review", "deliver", "--slot", ISO],
      ["review", "deliver", "--app", GAME, "--slot", "1793556000"],
      ["review", "deliver", "--app", GAME, "--slot", "2026-11-18T15:30:30Z"],
      ["review", "deliver", "--app", GAME, "--slot", "2026-11-18T15:30:00"],
      ["review", "deliver", "--app", "no-such-game", "--slot", ISO],
      ["review", "deliver", "--app", GAME, "--slot", ISO, "--extra"],
      ["review", "deliver", "--game", GAME, "--slot", ISO],
      ["events", "ingest"],
      ["events", "ingest", "--app", "no-such-game"],
      ["events", "ingest", "--game", GAME],
      ["review", "show", "--game", GAME],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(root, argv);
      expect(result.code, argv.join(" ")).toBe(EXIT_USAGE);
      expect(result.out).toBe("");
      expect(result.err).toMatch(/^coordination-kit: /);
    }
    const missing = await run(join(fixture.base, "absent"), [
      "review",
      "deliver",
      "--app",
      GAME,
      "--slot",
      ISO,
    ]);
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    const record = join(reviewResultsDir(fixture.layout, fixture.game), `${SLOT}.json`);
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "{");
    const corrupt = await deliver(fixture);
    expect(corrupt).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(corrupt.err).toMatch(/^coordination-kit: review deliver failed: /);
  });

  it("stops on an aborted signal without a result or record, and removes its SIGTERM listener", async () => {
    const fixture = claudeFixture();
    useEnv(fixture);
    const aborted = await run(
      fixture.layout.root,
      ["review", "deliver", "--app", GAME, "--slot", ISO],
      { signal: AbortSignal.abort() },
    );
    expect(aborted).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(aborted.err).toContain("no delivery claimed");
    expect(existsSync(join(reviewResultsDir(fixture.layout, fixture.game), `${SLOT}.json`))).toBe(
      false,
    );
    const listeners = process.listenerCount("SIGTERM");
    const pending = deliver(fixture);
    expect(process.listenerCount("SIGTERM")).toBe(listeners + 1);
    expect((await pending).code).toBe(EXIT_OK);
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
  });
});

describe("app runner operations", () => {
  function soleApp() {
    const fixture = claudeFixture();
    const { config, configFile } = fixture.layout;
    writeFixtureJson(configFile, {
      appStateDir: "games",
      apps: { [GAME]: config.apps[GAME] },
      kits: {},
      schema: 1,
      sharedRoles: config.sharedRoles,
      timezone: config.timezone,
      wakeMinutes: [],
    });
    fixture.route({ state: "held", targets: [] });
    return fixture;
  }

  it.each(["COORDINATION_KIT_ROOT", "DELIVERY_KIT_ROOT"])(
    "requires explicit scope for mutations in a different workspace inherited from %s",
    async (variable) => {
      const { base, layout, unblock } = soleApp();
      const { root } = layout;
      const env = { [variable]: root };
      const foreign = { cwd: base, env };
      const review = ["review", "deliver", "--slot", ISO];
      const events = ["events", "ingest"];
      const refused = { code: EXIT_USAGE, err: expect.stringContaining("--app"), out: "" };
      expect(await run(undefined, review, foreign)).toMatchObject(refused);
      expect(await run(undefined, events, foreign)).toMatchObject(refused);
      expect(existsSync(join(unblock, "review-deliver"))).toBe(false);
      expect(existsSync(join(layout.varDir, "coordination"))).toBe(false);

      const explicit = await run(undefined, [...review, "--app", GAME], foreign);
      expect(explicit.code, explicit.err).toBe(EXIT_OK);
      expect(await run(undefined, ["--coordinator-root", root, ...review], foreign)).toEqual(
        explicit,
      );
      expect(await run(undefined, review, { cwd: root, env })).toEqual(explicit);
      expect((await run(undefined, [...events, "--app", GAME], foreign)).code).toBe(EXIT_OK);
      expect((await run(root, events, foreign)).code).toBe(EXIT_OK);
      expect((await run(undefined, events, { cwd: root, env })).code).toBe(EXIT_OK);
    },
  );

  it("defaults to a sole app for review and ingest, preserving explicit selection", async () => {
    const {
      layout: { root },
    } = soleApp();
    const implicit = await run(root, ["review", "deliver", "--slot", ISO]);
    expect(line(implicit)).toMatchObject({ appId: GAME, status: "skipped" });
    expect(await run(root, ["review", "deliver", "--app", GAME, "--slot", ISO])).toEqual(implicit);
    const events = await run(root, ["events", "ingest"]);
    expect(events.code, events.err).toBe(EXIT_OK);
    expect(line(events)).toMatchObject({ appId: GAME });
    expect((await run(root, ["events", "ingest", "--app", "unknown"])).code).toBe(EXIT_USAGE);
  });

  it("runs one review from reports-only configuration without an operator binding", async () => {
    const fixture = claudeFixture();
    fixture.route({ targets: [`${GAME}/tech`] });
    const { apps, kits, schema, sharedRoles, timezone, wakeMinutes } = fixture.layout.config;
    writeFileSync(
      fixture.layout.configFile,
      JSON.stringify({
        appStateDir: "games",
        apps,
        kits,
        schema,
        sharedRoles,
        timezone,
        wakeMinutes,
      }),
    );
    const reviewArgs = ["review", "deliver", "--app", GAME, "--slot", ISO];
    writeFileSync(
      fixture.game.configFile,
      JSON.stringify({
        reports: { recipient: "game-coordinator", scheduledTicks: false, workerParents: [] },
        schema: 1,
      }),
    );
    const review = await run(fixture.layout.root, reviewArgs, { env: fixture.env });
    expect(review.code, review.err).toBe(EXIT_OK);
    expect(line(review), review.out).toMatchObject({ appId: GAME, schema: 1, status: "delivered" });
    expect(await run(fixture.layout.root, reviewArgs)).toEqual(review);

    const ingest = await run(fixture.layout.root, ["events", "ingest", "--app", GAME]);
    expect(ingest.code, ingest.err).toBe(EXIT_OK);
    expect(line(ingest)).toMatchObject({ appId: GAME, schema: 1 });
  });
});

describe("direct reviews", () => {
  it("delivers an ordinary review after rename and displays the public address", async () => {
    const fixture = claudeFixture();
    const { layout } = fixture;
    fixture.route({ recipient: "game-coordinator", schema: 3, targets: [] });
    const env = { ...fixture.env, CLAUDE_CODE_SESSION_ID: RECIPIENT };
    const opened = await run(
      layout.root,
      ["question", "open", "q-keep", "--title", "Keep this open"],
      { env },
    );
    expect(opened.code, opened.err).toBe(EXIT_OK);
    const original = await run(
      layout.root,
      [
        "msg",
        "send",
        "--to",
        "game-coordinator",
        "--body",
        "Keep game-coordinator in this original",
      ],
      { env },
    );
    expect(original.code, original.err).toBe(EXIT_OK);
    const rename = await run(layout.root, [
      "role",
      "rename",
      "game-coordinator",
      "games-workspace",
      "--apply",
      "--expect-revision",
      "1",
    ]);
    expect(rename.code, rename.err).toBe(EXIT_OK);
    const delivered = await run(layout.root, ["review", "deliver", "--app", GAME, "--slot", ISO], {
      env: fixture.env,
    });
    expect(delivered.code, delivered.err).toBe(EXIT_OK);
    expect(line(delivered)).toMatchObject({
      detail: expect.stringContaining("stored for games-workspace:"),
      status: "delivered",
    });
    const stored = showBrief({ env: fixture.env }, layout, { game: GAME, slot: SLOT });
    expect(stored.recipient).toBe("game-coordinator");
    expect(stored.result.detail).toContain("stored for game-coordinator:");
    expect(stored.body).toContain("- store-question-pending game-coordinator: q-keep");
    const shown = await run(layout.root, ["review", "show", "--app", GAME, "--slot", ISO]);
    expect(shown.code, shown.err).toBe(EXIT_OK);
    expect(line(shown)).toMatchObject({
      body: expect.stringContaining("- store-question-pending games-workspace: q-keep"),
      counts: { byRole: { "games-workspace": { sent: expect.any(Number) } } },
      decisions: { pending: [{ id: "q-keep", role: "games-workspace" }] },
      messageId: stored.messageId,
      recipient: "games-workspace",
      result: { detail: line(delivered).detail },
    });
    expect(line(shown).body).not.toContain("game-coordinator:");
    expect((line(shown).counts as { byRole: object }).byRole).not.toHaveProperty(
      "game-coordinator",
    );
    const inbox = await run(
      layout.root,
      ["msg", "inbox", "--role", "games-workspace", "--include-body"],
      { env },
    );
    expect(inbox.code, inbox.err).toBe(EXIT_OK);
    expect(line(inbox)).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ body: "Keep game-coordinator in this original" }),
      ]),
    });
    expect(await deliver(fixture)).toEqual(delivered);
    const { at, body, ...snapshot } = stored;
    expect(showBrief({ env: fixture.env }, layout, { game: GAME, slot: SLOT })).toEqual({
      ...snapshot,
      at,
      body,
    });

    const slot = SLOT + 60;
    const replay = Store.forLayout({ clock: TEST_CLOCK, env: fixture.env }, layout);
    try {
      replay.append({
        actor: DELIVERY_KIT_ACTOR,
        key: `review.brief:${GAME}:${slot}`,
        kind: "review.brief",
        payload: {
          ...snapshot,
          slot,
          counts: {
            ...snapshot.counts,
            byRole: {
              ...(snapshot.counts.byRole as JsonObject),
              "games-workspace": { delivered: 0, retained: 0, sent: 7 },
            },
          },
          readyHandoffs: [
            {
              id: "ck-0002",
              owner: "game-coordinator",
              parent: { id: "ck-0001", owner: "game-coordinator", repository: "example" },
              readyAt: ISO,
              repository: "example",
            },
          ],
          exceptions: [
            ...snapshot.exceptions,
            {
              kind: "work-ready",
              role: "game-coordinator",
              id: "example:ck-0002",
              detail: "parent example:ck-0001, owner game-coordinator",
            },
            {
              kind: "wake-question-guarded",
              role: "game-coordinator",
              question: "q-keep",
              detail: "pending question",
            },
            {
              kind: "worker-unknown",
              role: "game-coordinator",
              detail: "native worker read unavailable",
            },
            { kind: "stalled", role: "game-coordinator", id: "original", sentAt: ISO },
            { kind: "retention-overdue", role: "game-coordinator", id: "retained", sentAt: ISO },
          ],
        } as unknown as JsonObject,
      });
    } finally {
      replay.close();
    }
    const later = await run(layout.root, [
      "review",
      "show",
      "--slot",
      new Date(slot * 1000).toISOString(),
    ]);
    expect(later.code, later.err).toBe(EXIT_OK);
    for (const kind of [
      "wake-question-guarded",
      "worker-unknown",
      "stalled",
      "retention-overdue",
    ]) {
      expect(line(later).body).toContain(`- ${kind} games-workspace:`);
    }
    expect(line(later).body).toContain(
      "- work-ready example:ck-0002 from games-workspace: parent example:ck-0001, owner games-workspace",
    );
    expect(line(later)).toMatchObject({
      counts: {
        byRole: {
          "game-coordinator": (snapshot.counts.byRole as JsonObject)["game-coordinator"],
          "games-workspace": { sent: 7 },
        },
      },
    });
    expect(
      showBrief({ env: fixture.env }, layout, { game: GAME, slot }).exceptions.at(-1)?.role,
    ).toBe("game-coordinator");
  });

  it("uses the selected app and replays its exact slot after a route change", async () => {
    const fixture = claudeFixture();
    rmSync(fixture.game.configFile);
    const route = { recipient: "game-coordinator", schema: 3, targets: [] };
    fixture.route(route);
    const args = ["review", "deliver", "--app", GAME, "--slot", ISO];
    const review = await run(fixture.layout.root, args, { env: fixture.env });
    expect(review.code, review.err).toBe(EXIT_OK);
    expect(line(review)).toMatchObject({ appId: GAME, status: "delivered" });

    const other = await run(fixture.layout.root, [
      ...args.slice(0, 3),
      "chibis-way-home",
      "--slot",
      ISO,
    ]);
    expect(other.code, other.err).toBe(EXIT_OK);
    expect(line(other)).toMatchObject({ reason: "nothing-due", status: "skipped" });

    fixture.route({ ...route, state: "held" });
    expect(await run(fixture.layout.root, args)).toEqual(review);
    const next = await run(fixture.layout.root, [
      ...args.slice(0, -1),
      new Date((SLOT + 60) * 1000).toISOString(),
    ]);
    expect(next.code, next.err).toBe(EXIT_OK);
    expect(line(next)).toMatchObject({ reason: "held", status: "skipped" });
    expect(existsSync(fixture.game.configFile)).toBe(false);
  });

  it("uses only the configured standalone project ID as the review scope", async () => {
    const root = mkdtempSync(join(tmpdir(), "direct-review-"));
    TEST_GIT(root, ["init", "-q", "--initial-branch=main"]);
    writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
    const id = "standalone-example";
    writeFixtureJson(join(root, "coordination-kit.json"), {
      project: { id, roles: ["maintainer"] },
      review: "chat",
      schema: 1,
    });
    const layout = loadLayout(root);
    const noReceipts = cursorDigest(layout);
    createRegistry(TEST_CLOCK, layout, {
      harness: "claude",
      host: { nativeProjectId: id, root: "." },
      operations: {},
      roles: {
        maintainer: {
          conversations: { claude: "00000000-0000-4000-8000-000000000001" },
          ownership: "active",
          worktree: ".",
        },
      },
      schema: 1,
      transfers: [],
    });
    const args = ["review", "deliver", "--app", id, "--slot", ISO];
    const route = { host: id, recipient: "maintainer", schema: 3, state: "active", targets: [] };
    writeFixtureJson(layout.routeFile, { ...route, host: GAME });
    const invalid = await run(root, args);
    expect(invalid.code, invalid.err).toBe(EXIT_OK);
    expect(line(invalid)).toMatchObject({ reason: "route-unavailable", status: "deferred" });

    writeFixtureJson(layout.routeFile, route);
    const nextSlot = new Date((SLOT + 60) * 1000).toISOString();
    const nextArgs = [...args.slice(0, -1), nextSlot];
    const result = await run(root, nextArgs);
    expect(result.code, result.err).toBe(EXIT_OK);
    expect(line(result)).toMatchObject({ appId: id, slot: nextSlot, status: "delivered" });
    expect(await run(root, nextArgs)).toEqual(result);
    expect(await run(root, ["review", "deliver", "--slot", nextSlot])).toEqual(result);
    expect((await run(root, ["events", "ingest"])).code).toBe(EXIT_USAGE);
    const show = await run(root, ["review", "show", "--app", id, "--slot", nextSlot]);
    expect(show.code, show.err).toBe(EXIT_OK);
    expect(line(show)).toMatchObject({ appId: id, recipient: "maintainer", slot: nextSlot });

    expect((await run(root, ["review", "deliver", "--app", GAME, "--slot", ISO])).code).toBe(
      EXIT_USAGE,
    );
    expect((await run(root, ["events", "ingest", "--app", id])).code).toBe(EXIT_USAGE);
    expect(existsSync(join(root, "delivery-kit.json"))).toBe(false);
    expect(existsSync(join(layout.varDir, "reviews", id))).toBe(false);
    expect(existsSync(join(layout.varDir, "review-deliver", id, "deliver.lock"))).toBe(true);
    expect(cursorDigest(layout)).not.toBe(noReceipts);
  });
});

describe("reason tokens", () => {
  it("keeps the fixed token set", () => {
    expect([...REASON_TOKENS].sort()).toEqual(
      [
        "already-delivered",
        "cli-error",
        "compaction-reserved",
        "held",
        "in-flight",
        "no-events",
        "nothing-due",
        "outbox-unreadable",
        "question-pending",
        "receipt-ambiguous",
        "recipient-busy",
        "recipient-unavailable",
        "route-unavailable",
      ].sort(),
    );
  });
});
