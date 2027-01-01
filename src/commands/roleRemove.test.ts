import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runningClient } from "../adapters/claude/testFixture.ts";
import { wakeFilePath, writeWakeFile } from "../adapters/shared/wakeFile.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CLOCK } from "../core/testFixtures.ts";
import * as registryStore from "../registry/store.ts";
import { readRegistry } from "../registry/store.ts";
import { GAME, storeFixture, TECH, withStore } from "../store/testStore.ts";
import { cliAt, runCli } from "../testCli.ts";

const [ART, GAMEPLAY, TECH_ROLE] = ["art", "gameplay", "tech"].map((name) => `${GAME}/${name}`) as [
  string,
  string,
  string,
];

/** The store fixture with every session on Claude, so no Codex socket is consulted. */
function setup() {
  const fixture = storeFixture((sessions) => {
    for (const session of sessions) {
      session.harness = "claude";
    }
  });
  const { layout, root } = fixture;
  const env = { HOME: "/nonexistent/fixture", PATH: process.env.PATH };
  const checkout = resolve(root, layout.config.projects[GAME]!.path);
  const work = join(checkout, "docs", "work");
  mkdirSync(work, { recursive: true });
  const workFile = (id: string) => join(work, `${id}.md`);
  for (const [id, role] of [
    ["adw-0001", "art"],
    ["adw-0002", "tech"],
  ] as const) {
    writeFileSync(
      workFile(id),
      `---\nid: ${id}\ntitle: Plan\nstatus: approved\nrole: ${role}\n---\n`,
    );
  }
  return {
    ...fixture,
    addresses: () => readRegistry(loadLayout(root)).sessions.map(({ address }) => address),
    entry: () => JSON.parse(readFileSync(layout.configFile, "utf8")).projects[GAME],
    env,
    operator: cliAt(root, root, env),
    role: (id: string) => /^role: (.*)$/mu.exec(readFileSync(workFile(id), "utf8"))?.[1],
    startWork(id: string, owner: string) {
      withStore(loadLayout(root), (store) => {
        store.append({
          actor: { conversation: null, address: owner },
          key: `work.started:${GAME}:${id}`,
          kind: "work.started",
          payload: { id, owner, parent: null, repository: GAME },
        });
      });
    },
    tech: cliAt(root, root, { ...env, CLAUDE_CODE_SESSION_ID: TECH }),
    workFile,
    workOwner: (id: string) =>
      withStore(loadLayout(root), (store) => store.index.get("work", [GAME, id])?.owner),
  };
}

describe("role remove", () => {
  it("removes one of three roles with its sessions, and keeps its history and instructions", async () => {
    const { addresses, entry, env, layout, operator, role, root, workFile } = setup();
    const instructions = join(root, "docs", "roles", "art.md");
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(instructions, "Draw.\n");
    writeWakeFile(TEST_CLOCK, layout, { count: 1, session: "archie-art" });
    const sent = await operator("msg", "send", "--to", ART, "--body", "Go.");
    const { id } = (sent.json as { message: { id: string } }).message;

    const { code, err, out } = await runCli(root, env, [
      "--workspace",
      root,
      "role",
      "remove",
      ART,
    ]);
    expect(code, err).toBe(EXIT_OK);
    expect(out).toContain(
      `Removed role ${ART}\nKept ${instructions}, which no role reads now\n` +
        `Updated ${workFile("adw-0001")}\n` +
        `Still open, with the command that settles each:\n- message ${id}: msg close ${id}\n`,
    );
    expect(out).toContain(`Next: commit ${layout.configFile} and ${workFile("adw-0001")}\n`);
    expect(entry()).toMatchObject({ defaultRole: "tech", roles: ["gameplay", "tech"] });
    expect(addresses()).not.toContain(ART);
    expect(addresses()).toContain(TECH_ROLE);
    expect(existsSync(wakeFilePath(layout, "archie-art"))).toBe(false);
    expect([role("adw-0001"), role("adw-0002")]).toEqual([undefined, "tech"]);
    expect((await operator("msg", "history")).out).toContain(ART);
    expect(await operator("role", "remove", ART)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(`"address-unknown","reason":"project ${GAME} has no role art;`),
    });
  });

  it("makes the last role the only one while its session runs, and role add reverses it", async () => {
    const { addresses, entry, layout, operator, role, startWork, tech, workOwner } = setup();
    expect((await operator("role", "remove", ART)).code).toBe(EXIT_OK);
    startWork("adw-0002", TECH_ROLE);
    await runningClient(layout, "archie-tech");
    for (let round = 0; round < 2; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      const removed = await operator("role", "remove", GAMEPLAY);
      expect(removed.code, removed.err).toBe(EXIT_OK);
      expect(removed.json).toMatchObject({
        address: GAMEPLAY,
        renamed: { from: TECH_ROLE, to: GAME },
        resumed: false,
      });
      expect(entry()).not.toHaveProperty("roles");
      expect(entry()).not.toHaveProperty("defaultRole");
      expect(addresses()).toContain(GAME);
      expect([role("adw-0002"), workOwner("adw-0002")]).toEqual([undefined, GAME]);
      // eslint-disable-next-line no-await-in-loop
      expect((await tech("session", "join")).json).toMatchObject({
        address: GAME,
        session: { name: "archie-tech" },
      });
      // eslint-disable-next-line no-await-in-loop
      expect((await operator("role", "add", TECH_ROLE)).err).toBe(
        `{"error":"role-exists","reason":"the only role of ${GAME} becomes ${TECH_ROLE} again, ` +
          'the name it had; choose another name"}\n',
      );
      // eslint-disable-next-line no-await-in-loop
      const added = await operator("role", "add", GAMEPLAY);
      expect(added.code, added.err).toBe(EXIT_OK);
      expect(added.json).toMatchObject({ renamed: { from: GAME, to: TECH_ROLE } });
      expect(workOwner("adw-0002")).toBe(TECH_ROLE);
      expect(addresses()).toContain(TECH_ROLE);
    }
    expect((await operator("store", "verify")).code).toBe(EXIT_OK);
  });

  it("keeps launch.delivery.notify to the addresses that remain", async () => {
    const { layout, operator } = setup();
    const config = () => JSON.parse(readFileSync(layout.configFile, "utf8"));
    const launch = { delivery: { notify: [ART, TECH_ROLE, GAME] } };
    writeFileSync(layout.configFile, JSON.stringify({ ...config(), launch }));
    expect((await operator("role", "remove", ART)).code).toBe(EXIT_OK);
    expect(config().launch.delivery.notify).toEqual([TECH_ROLE, GAME]);
    expect((await operator("role", "remove", GAMEPLAY)).code).toBe(EXIT_OK);
    expect(config().launch.delivery.notify).toEqual([GAME]);
  });

  it("adds a removed role again with its history, and refuses only a renamed name", async () => {
    const { operator, root } = setup();
    const kit = "game-kit";
    const [main, api, ui] = ["main", "api", "ui"].map((name) => `${kit}/${name}`) as [
      string,
      string,
      string,
    ];
    const ok = async (...args: string[]) => {
      const result = await operator(...args);
      expect(result.code, result.err).toBe(EXIT_OK);
      return result.json as Record<string, unknown>;
    };
    const send = (to: string) => ok("msg", "send", "--to", to, "--body", `To ${to}.`);
    /** The number of messages sent to each role, under the current names. */
    const received = () =>
      withStore(loadLayout(root), (store) =>
        [main, api, ui].map(
          (address) =>
            store.index.rows("messages").filter((row) => row.to_address === address).length,
        ),
      );
    await send(kit);
    await ok("role", "add", api);
    await send(api);
    expect(await ok("role", "remove", api)).toMatchObject({ renamed: { from: main, to: kit } });
    expect(await ok("role", "add", api)).toMatchObject({ renamed: { from: kit, to: main } });
    expect(received()).toEqual([1, 1, 0]);

    expect(await ok("role", "remove", main)).toMatchObject({ renamed: { from: api, to: kit } });
    await send(kit);
    expect(await ok("role", "add", ui)).toMatchObject({ renamed: { from: kit, to: api } });
    expect(await ok("role", "add", main)).toMatchObject({ renamed: null });
    expect(received()).toEqual([1, 2, 0]);

    await ok("role", "rename", ui, `${kit}/web`);
    expect((await operator("role", "add", ui)).err).toBe(
      `{"error":"name-taken","reason":"${ui}"}\n`,
    );
  });

  it("refuses a running session and started work, and changes nothing", async () => {
    const { env, layout, operator, root, startWork } = setup();
    startWork("adw-0001", ART);
    startWork("adw-0002", TECH_ROLE);
    await runningClient(layout, "archie-art");
    const before = [layout.configFile, layout.registryFile].map((path) => readFileSync(path));
    const refused = await operator("role", "remove", ART);
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(refused.err)).toMatchObject({
      address: ART,
      blockers: [
        { id: `${ART} (claude)`, kind: "session" },
        { id: `${GAME}:adw-0001`, kind: "work" },
      ],
      error: "remove-blocked",
    });
    const text = await runCli(root, env, ["--workspace", root, "role", "remove", ART]);
    expect(text.err.split("\n")).toEqual([
      "coordination-kit: game-coordinator: it has a session that runs or may run, or started work: " +
        `session ${ART} (claude); work ${GAME}:adw-0001 (remove-blocked)`,
      `  session ${ART} (claude): session stop ${ART} --harness claude`,
      `  work ${GAME}:adw-0001: work close ${GAME}:adw-0001`,
      "",
    ]);
    expect([layout.configFile, layout.registryFile].map((path) => readFileSync(path))).toEqual(
      before,
    );
  });

  it("refuses the default role of several, the only role and a session of another project", async () => {
    const { operator, tech } = setup();
    expect((await operator("role", "remove", TECH_ROLE)).err).toBe(
      `{"error":"default-role","reason":"${TECH_ROLE} is the default role; ` +
        `set defaultRole of ${GAME} in coordination-kit.json to another role first"}\n`,
    );
    expect((await operator("role", "remove", "art-kit")).err).toBe(
      '{"error":"only-role","reason":"art-kit has no other role; project remove art-kit removes the project"}\n',
    );
    expect((await operator("role", "remove", GAME)).code).toBe(EXIT_USAGE);
    expect((await tech("role", "remove", ART)).err).toContain('"caller-unauthorized"');
    expect((await operator("role", "remove", ART)).code).toBe(EXIT_OK);
    // One role remains, so the default role can go.
    expect((await operator("role", "remove", TECH_ROLE)).json).toMatchObject({
      renamed: { from: GAMEPLAY, to: GAME },
    });
  });

  it("finishes a removal interrupted after the configuration was written", async () => {
    const { addresses, entry, operator, role, startWork, workOwner } = setup();
    // The remaining role's work history moves to the project on the resumed rename.
    startWork("adw-0009", TECH_ROLE);
    expect((await operator("role", "remove", ART)).code).toBe(EXIT_OK);
    const spy = vi.spyOn(registryStore, "renameRegistry").mockImplementationOnce(() => {
      throw new Error("interrupted");
    });
    try {
      expect((await operator("role", "remove", GAMEPLAY)).code).toBe(EXIT_INVALID);
    } finally {
      spy.mockRestore();
    }
    expect(entry()).not.toHaveProperty("roles");
    const finished = await operator("role", "remove", GAMEPLAY);
    expect(finished.code, finished.err).toBe(EXIT_OK);
    expect(finished.json).toMatchObject({ renamed: { from: TECH_ROLE, to: GAME }, resumed: true });
    expect(addresses()).toContain(GAME);
    expect(addresses()).not.toContain(TECH_ROLE);
    expect([role("adw-0002"), workOwner("adw-0009")]).toEqual([undefined, GAME]);
    expect((await operator("role", "remove", GAMEPLAY)).err).toContain('"address-unknown"');
  });

  it("uses the latest survivor when a repeated removal is interrupted", async () => {
    const { entry, layout, operator, startWork, workOwner } = setup();
    const ok = async (...args: string[]) => {
      const result = await operator(...args);
      expect(result.code, result.err).toBe(EXIT_OK);
      return result;
    };
    await ok("role", "remove", ART);
    await ok("role", "remove", GAMEPLAY);
    await ok("role", "add", GAMEPLAY);
    await ok("role", "add", ART);
    const written = JSON.parse(readFileSync(layout.configFile, "utf8"));
    written.projects[GAME].defaultRole = "gameplay";
    writeFileSync(layout.configFile, `${JSON.stringify(written, null, 2)}\n`);
    await ok("role", "remove", TECH_ROLE);
    startWork("adw-0003", ART);

    const spy = vi.spyOn(registryStore, "renameRegistry").mockImplementationOnce(() => {
      throw new Error("interrupted");
    });
    try {
      expect((await operator("role", "remove", GAMEPLAY)).code).toBe(EXIT_INVALID);
    } finally {
      spy.mockRestore();
    }
    expect(entry()).not.toHaveProperty("roles");

    const finished = await operator("role", "remove", GAMEPLAY);
    expect(finished.code, finished.err).toBe(EXIT_OK);
    expect(finished.json).toMatchObject({
      renamed: { from: ART, to: GAME },
      resumed: true,
    });
    expect(workOwner("adw-0003")).toBe(GAME);
  });
});
