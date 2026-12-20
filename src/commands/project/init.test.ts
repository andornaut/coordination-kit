import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../../cli.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
} from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { stateDirectory } from "../../core/configuration/stateDirectory.ts";
import { readJson } from "../../core/files/durable.ts";
import { systemGit } from "../../core/git.ts";
import { readRegistry } from "../../registry/store.ts";
import { init } from "./init.ts";

const MAINTAINER = "00000000-0000-4000-8000-000000000001";
const REVIEWER = "00000000-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000003";
const git = systemGit({});

/** The rule a user adds so Git ignores every kit's state folder; `init` never writes it. */
const IGNORE = "/.*-kit/\n";

/** A project directory, a Git repository unless `plain`. */
function fixture(plain = false): string {
  const root = mkdtempSync(join(tmpdir(), "standalone-project-"));
  if (!plain) {
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
  }
  return root;
}

async function run(handler: Handler, root: string, ...args: string[]) {
  let out = "";
  let err = "";
  const code = await handler(
    { cwd: root, env: {}, err: (line) => (err += line), out: (line) => (out += line) },
    root,
    args,
  );
  return { code, err, json: out === "" ? null : (JSON.parse(out) as unknown) };
}

/** `role join` through the CLI from `root` as the session `env` names. */
function joiner(root: string, env: NodeJS.ProcessEnv, cwd = root) {
  return (...args: string[]) =>
    run(
      (io, _root, argv) => main({ ...io, cwd, env }, argv),
      root,
      "--root",
      root,
      "role",
      "join",
      ...args,
    );
}

describe("standalone init", () => {
  it("updates only its local managed section", async () => {
    const root = fixture();
    const path = join(root, "AGENTS.md");
    const custom = [
      "# Local instructions",
      "<!-- BEGIN faramir: credentials -->",
      "Use configured credential references.",
      "<!-- END faramir: credentials -->",
      "",
    ].join("\r\n");
    writeFileSync(path, custom);
    expect(await run(init, root, "--app", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "update", path } } },
    });
    const first = readFileSync(path, "utf8");
    expect(first.startsWith(custom)).toBe(true);
    expect(first).toContain("Integrate it, then verify the integrated revision");
    expect(first).toContain("skip routine lifecycle skill announcements.");
    expect(first).toContain("Surface meaningful decisions, blockers, approvals, and results");
    expect(existsSync(join(root, "docs", "work"))).toBe(true);
    expect(git(root, ["check-ignore", "--", "AGENTS.md"])).toContain("AGENTS.md");
    expect(await run(init, root, "--app", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "preserve" } } },
    });
    expect(readFileSync(path, "utf8")).toBe(first);
    writeFileSync(
      path,
      `${first.replace("Integrate it, then verify the integrated revision", "Stale managed instructions.")}After.\r\n`,
    );
    expect(await run(init, root, "--app", "sample")).toMatchObject({ code: EXIT_OK });
    expect(readFileSync(path, "utf8")).toBe(`${first}After.\r\n`);
    const brokerEnd = "<!-- END faramir: credentials -->\r\n";
    const overlap = `${first.replace(brokerEnd, "")}${brokerEnd}`;
    writeFileSync(path, overlap);
    expect(await run(init, root, "--app", "sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"instructions-markers-invalid","reason":"overlapping managed instruction sections"}\n',
    });
    expect(readFileSync(path, "utf8")).toBe(overlap);
  });

  it("names role join and the work verbs in local instructions and preserves a tracked file", async () => {
    const root = fixture();
    expect(await run(init, root, "--app", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "create" } } },
    });
    const instructions = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(instructions).toContain("run `role join sample` once");
    expect(instructions).toContain(`\`coordination-kit --root ${root} COMMAND\``);
    for (const verb of ["new", "start", "ready", "ai-review", "verify", "list", "show"]) {
      expect(instructions).toContain(`\`work ${verb}`);
    }
    expect(instructions).not.toMatch(/task |session start|project register|work commit/);
    expect(instructions).toContain("which writes its work file, and commit it\nto the default");
    const several = fixture();
    await run(init, several, "--app", "sample", "--role", "maintainer", "--role", "reviewer");
    expect(readFileSync(join(several, "AGENTS.md"), "utf8")).toContain(
      "Coordination Kit roles: sample/maintainer, sample/reviewer.",
    );
    const other = fixture();
    writeFileSync(join(other, "AGENTS.md"), "# Tracked instructions\n");
    git(other, ["add", "AGENTS.md"]);
    expect(await run(init, other, "--app", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "preserve-tracked" } } },
    });
    expect(readFileSync(join(other, "AGENTS.md"), "utf8")).toBe("# Tracked instructions\n");
  });

  it("infers the app ID and points the next steps at role join and work", async () => {
    const root = join(fixture(true), "sample-project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    const project = basename(root);
    expect(await run(init, root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(`/apps/${project}/short: is required`),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--short", "sample")).toMatchObject({
      code: EXIT_OK,
      json: {
        app: project,
        roles: [project],
        scaffold: {
          next: [
            `coordination-kit --root ${root} role join ${project}`,
            `coordination-kit --root ${root} work list`,
          ],
        },
      },
    });
    const entry = "/opt/kit's tools/dist/cli.js";
    let out = "";
    await init(
      { cwd: root, entry, env: {}, err: () => {}, out: (line) => (out += line) },
      root,
      [],
    );
    expect(JSON.parse(out).scaffold.next).toEqual([
      `node '/opt/kit'\\''s tools/dist/cli.js' --root ${root} role join ${project}`,
      `node '/opt/kit'\\''s tools/dist/cli.js' --root ${root} work list`,
    ]);
    // Agent shells lose shell functions between commands, so the section names the exact prefix.
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain(
      `\`node '/opt/kit'\\''s tools/dist/cli.js' --root ${root} COMMAND\``,
    );
    expect(readJson(join(root, "coordination-kit.json"))).toEqual({
      apps: { [project]: { path: ".", short: "sample" } },
      schema: 2,
    });
  });

  it("requires explicit short and display names for a long app ID and preserves them on retry", async () => {
    const root = fixture();
    const id = "a".repeat(33);
    const name = "N".repeat(32);
    expect(await run(init, root, "--app", id)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(`/apps/${id}/name: is required`),
    });
    expect(
      await run(init, root, "--app", id, "--short", "ninechars", "--name", name),
    ).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(`/apps/${id}/short: must be at most 8 characters`),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--app", id, "--short", "project", "--name", name)).toMatchObject({
      code: EXIT_OK,
      json: { app: id, roles: [id] },
    });
    expect(loadLayout(root).config.apps[id]).toMatchObject({ name, short: "project", roles: [id] });
    expect(await run(init, root)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await run(init, root, "--short", "other")).toMatchObject({ code: EXIT_REFUSED });
    expect(await run(init, root, "--name", "Other")).toMatchObject({ code: EXIT_REFUSED });
    expect(loadLayout(root).config.apps[id]).toMatchObject({ name, short: "project" });
  });

  it("scaffolds role instructions per declared role, preserves existing ones and passes check", async () => {
    const root = fixture();
    const file = (name: string) => join(root, "docs", "roles", `${name}.md`);
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(file("reviewer"), "# Reviewer\n");
    const args = ["--app", "sample", "--role", "maintainer", "--role", "reviewer"];
    expect(await run(init, root, ...args)).toMatchObject({
      code: EXIT_OK,
      json: {
        scaffold: {
          roleInstructions: [
            { action: "create", path: file("maintainer"), role: "sample/maintainer" },
            { action: "preserve", path: file("reviewer"), role: "sample/reviewer" },
          ],
        },
      },
    });
    expect(readJson(join(root, "coordination-kit.json"))).not.toHaveProperty("instructionsRoot");
    expect(readFileSync(file("maintainer"), "utf8")).toMatch(/^# sample\/maintainer\n/);
    expect(readFileSync(file("reviewer"), "utf8")).toBe("# Reviewer\n");
    expect(await run(init, root)).toMatchObject({
      json: { scaffold: { roleInstructions: [{ action: "preserve" }, { action: "preserve" }] } },
    });
    const author = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
    const checked = async (directory: string) => {
      git(directory, ["add", "-A"]);
      git(directory, [...author, "commit", "-qm", "Set up"]);
      // The checkout's one remote names the default branch.
      git(directory, ["remote", "add", "origin", join(directory, "unused-remote")]);
      git(directory, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(directory, ["remote", "set-head", "origin", "main"]);
      return run((io, _root, argv) => main(io, argv), directory, "--root", directory, "check");
    };
    expect(await checked(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });

    // A single-role project needs no role instructions.
    const single = fixture();
    expect(await run(init, single, "--app", "solo")).toMatchObject({
      json: { scaffold: { roleInstructions: [] } },
    });
    expect(readJson(join(single, "coordination-kit.json"))).not.toHaveProperty("instructionsRoot");
    expect(existsSync(join(single, "docs", "roles"))).toBe(false);
    expect(await checked(single)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  });

  it("validates the inferred name and reuses an existing explicit app ID", async () => {
    const root = join(fixture(true), "Invalid Project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    expect(await run(init, root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("/apps/Invalid Project"),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--app", "sample")).toMatchObject({ code: EXIT_OK });
    expect(await run(init, root)).toMatchObject({
      code: EXIT_OK,
      json: { app: "sample", duplicate: true },
    });
  });

  it("refuses to initialize a canonical app workspace", async () => {
    const root = fixture();
    const config = {
      apps: {
        example: { name: "Example", path: "../example" },
        workspace: { path: ".", short: "work" },
      },
      schema: 2,
    };
    const configPath = join(root, "coordination-kit.json");
    writeFileSync(configPath, JSON.stringify(config));

    expect(await run(init, root, "--app", "sample")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"shared-workspace-layout"}\n',
      json: null,
    });
    expect(Object.keys(loadLayout(root).config.apps)).toEqual(["example", "workspace"]);
    expect(readFileSync(configPath, "utf8")).toBe(JSON.stringify(config));
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(IGNORE);
  });

  it("scaffolds scoped Git files, leaves unrelated config and state intact and repeats unchanged", async () => {
    const root = fixture();
    const unrelated = join(root, "config.json");
    const varDir = join(root, "state");
    const ignore = join(root, ".gitignore");
    writeFileSync(unrelated, '{"unrelated":true}\n');
    mkdirSync(varDir);
    writeFileSync(join(varDir, "fixture"), "untouched");
    writeFileSync(ignore, `unrelated-pattern\n${IGNORE}`);
    const args = [
      "--app",
      "sample-project",
      "--short",
      "sample",
      "--role",
      "maintainer",
      "--role",
      "reviewer",
    ];
    const roles = ["sample-project/maintainer", "sample-project/reviewer"];
    expect(await run(init, root, ...args)).toMatchObject({
      code: EXIT_OK,
      json: {
        app: "sample-project",
        defaultRole: "sample-project/maintainer",
        duplicate: false,
        revision: 1,
        roles,
      },
    });
    expect(readFileSync(ignore, "utf8")).toBe(`unrelated-pattern\n${IGNORE}`);
    expect(readFileSync(unrelated, "utf8")).toBe('{"unrelated":true}\n');
    expect(readFileSync(join(varDir, "fixture"), "utf8")).toBe("untouched");
    const layout = loadLayout(root);
    expect(layout).toMatchObject({
      config: {
        apps: {
          "sample-project": { defaultRole: "sample-project/maintainer", path: ".", roles },
        },
      },
      configFile: join(root, "coordination-kit.json"),
      varDir: join(root, ".coordination-kit"),
    });
    expect(stateDirectory(layout)).toBe(layout.varDir);
    expect(readRegistry(layout)).toMatchObject({
      roles: {
        "sample-project/maintainer": { conversations: {} },
        "sample-project/reviewer": { conversations: {} },
      },
    });
    expect(git(root, ["ls-files", "--", "coordination-kit.json"])).toBe("");
    const before = [layout.configFile, layout.registryFile, ignore].map((path) =>
      readFileSync(path),
    );
    expect(await run(init, root, "--app", "sample-project")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, revision: 1 },
    });
    expect(await run(init, root, "--app", "different")).toMatchObject({ code: EXIT_REFUSED });
    expect(
      [layout.configFile, layout.registryFile, ignore].map((path) => readFileSync(path)),
    ).toEqual(before);
  });

  it("refuses a state folder Git does not ignore and never writes .gitignore", async () => {
    const root = fixture();
    const ignore = join(root, ".gitignore");
    writeFileSync(ignore, "/.worktrees/\nbuild/\n");
    expect(await run(init, root, "--app", "sample")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"state-not-ignored","reason":"add /.coordination-kit/ to .gitignore"}\n',
      json: null,
    });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(readFileSync(ignore, "utf8")).toBe("/.worktrees/\nbuild/\n");

    const bare = fixture();
    rmSync(join(bare, ".gitignore"));
    expect(await run(init, bare, "--app", "sample")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(bare, ".gitignore"))).toBe(false);
  });

  it("writes no forge integration and leaves an ignored config to the user", async () => {
    const root = fixture();
    writeFileSync(join(root, ".gitignore"), `${IGNORE}*.json\n`);
    expect(await run(init, root, "--app", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { roles: ["sample"] },
    });
    expect(readJson(join(root, "coordination-kit.json"))).toEqual({
      apps: { sample: { path: "." } },
      schema: 2,
    });
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(`${IGNORE}*.json\n`);
    expect(git(root, ["status", "--porcelain"])).not.toContain("coordination-kit");
  });

  it("rejects invalid input and existing managed or symlinked state before overwriting", async () => {
    const root = fixture();
    for (const args of [
      ["--provider", "github"],
      ["--repository", "owner/repo"],
      ["--role", "only"],
      ["--default-role", "sample"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(init, root, "--app", "sample", ...args), args[0]).toMatchObject({
        code: EXIT_USAGE,
      });
    }
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    // Outside a Git checkout, Git itself fails.
    expect(await run(init, fixture(true), "--app", "sample")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("coordination-kit: git-failed: "),
    });
    const target = fixture();
    symlinkSync(target, join(root, ".coordination-kit"), "dir");
    expect(await run(init, root, "--app", "sample")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(target, "registry.json"))).toBe(false);
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
  });

  it("preserves a pending initial configuration and refuses independently tracked runtime paths", async () => {
    const root = fixture();
    const configPath = join(root, "coordination-kit.json");
    const config = '{"schema":2,"apps":{"sample":{"path":"."}}}';
    writeFileSync(configPath, config);
    expect(await run(init, root, "--app", "other")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(await run(init, root, "--app", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, revision: 1 },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);

    const tracked = fixture();
    rmSync(join(tracked, ".gitignore"));
    mkdirSync(join(tracked, ".coordination-kit"));
    writeFileSync(join(tracked, ".coordination-kit", "fixture"), "tracked");
    git(tracked, ["add", "--", ".coordination-kit/fixture"]);
    expect(await run(init, tracked, "--app", "sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"state-dir-tracked"}\n',
    });
  });
});

describe("standalone role join", () => {
  it.each([
    ["CODEX_THREAD_ID", "codex"],
    ["CLAUDE_CODE_SESSION_ID", "claude"],
  ])(
    "binds the sole role from a %s session and syncs the same skills for either harness",
    async (variable, harness) => {
      const root = fixture();
      await run(init, root, "--app", "sample");
      const join_ = joiner(root, { [variable]: MAINTAINER });
      expect(await join_("sample")).toMatchObject({
        code: EXIT_OK,
        json: {
          bound: true,
          conversation: MAINTAINER,
          harness,
          role: "sample",
          skillSync: { linked: true },
        },
      });
      for (const skill of ["coordination-lifecycle", "coordination-session"]) {
        expect(existsSync(join(root, ".agents", "skills", skill, "SKILL.md"))).toBe(true);
      }
      expect(readlinkSync(join(root, ".claude", "skills"))).toBe("../.agents/skills");
      expect(existsSync(join(root, ".codex"))).toBe(false);
      expect(readRegistry(loadLayout(root)).roles.sample).toMatchObject({
        conversations: { [harness]: MAINTAINER },
      });
      expect(await join_()).toMatchObject({ code: EXIT_OK, json: { bound: false } });
    },
  );

  it("binds and overwrites a locally edited managed skill", async () => {
    const root = fixture();
    await run(init, root, "--app", "sample");
    const path = join(root, ".agents", "skills", "coordination-lifecycle");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "Local lifecycle.\n");
    const result = await joiner(root, { CODEX_THREAD_ID: MAINTAINER })("sample");
    expect(result).toMatchObject({
      code: EXIT_OK,
      json: { conversation: MAINTAINER, skillSync: { linked: true } },
    });
    expect(readFileSync(join(path, "SKILL.md"), "utf8")).not.toBe("Local lifecycle.\n");
  });

  it("refuses a plain shell and an ambiguous session without changing the registry", async () => {
    const root = fixture();
    await run(init, root, "--app", "sample");
    const both = { CLAUDE_CODE_SESSION_ID: REVIEWER, CODEX_THREAD_ID: MAINTAINER };
    expect(await joiner(root, {})("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"session-required"}\n',
    });
    expect(await joiner(root, both)("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"caller-ambiguous"}\n',
    });
    expect(await joiner(root, { CODEX_THREAD_ID: "malformed" })("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"invalid-native-id"}\n',
    });
    expect(readRegistry(loadLayout(root)).revision).toBe(1);
  });

  it("addresses each role of a project with several and binds one conversation per role", async () => {
    const root = fixture();
    await run(init, root, "--app", "sample", "--role", "maintainer", "--role", "reviewer");
    const maintainer = joiner(root, { CODEX_THREAD_ID: MAINTAINER });
    const reviewer = joiner(root, { CLAUDE_CODE_SESSION_ID: REVIEWER });
    expect(await maintainer("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"role-ambiguous","reason":"address one role as sample/ROLE or use --default-role"}\n',
    });
    expect(await maintainer()).toMatchObject({ err: '{"error":"caller-unbound"}\n' });
    // --default-role joins the app's default role, the first listed.
    expect(await maintainer("sample", "--default-role")).toMatchObject({
      code: EXIT_OK,
      json: { bound: true, registry: { revision: 2 }, role: "sample/maintainer" },
    });
    expect(await maintainer("sample/reviewer")).toMatchObject({
      err: '{"error":"caller-bound"}\n',
    });
    expect(await reviewer("sample/reviewer")).toMatchObject({
      code: EXIT_OK,
      json: { harness: "claude", registry: { revision: 3 } },
    });
    expect(await joiner(root, { CODEX_THREAD_ID: OTHER })("sample/maintainer")).toMatchObject({
      err: '{"error":"role-bound","reason":"take it over with role join --replace"}\n',
    });
    expect(readRegistry(loadLayout(root))).toMatchObject({
      revision: 3,
      roles: {
        "sample/maintainer": { conversations: { codex: MAINTAINER } },
        "sample/reviewer": { conversations: { claude: REVIEWER }, harness: "claude" },
      },
    });
  });

  it("binds a role added to an existing project configuration", async () => {
    const root = fixture();
    await run(init, root, "--app", "sample", "--role", "maintainer", "--role", "reviewer");
    writeFileSync(
      join(root, "coordination-kit.json"),
      JSON.stringify({
        apps: {
          sample: {
            defaultRole: "maintainer",
            path: ".",
            roles: ["maintainer", "reviewer", "constructor"],
          },
        },
        schema: 2,
      }),
    );
    expect(await joiner(root, { CODEX_THREAD_ID: REVIEWER })("sample/constructor")).toMatchObject({
      code: EXIT_OK,
      json: { registry: { revision: 2 }, role: "sample/constructor" },
    });
    expect(readRegistry(loadLayout(root)).roles["sample/constructor"]).toMatchObject({
      conversations: { codex: REVIEWER },
    });
  });

  it("joins from a linked worktree with the primary checkout as the root and syncs skills there", async () => {
    const root = fixture();
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    git(root, [...identity, "commit", "--allow-empty", "-qm", "Initial"]);
    expect(await run(init, root, "--app", "sample")).toMatchObject({ code: EXIT_OK });
    const linked = join(root, ".worktrees", "sample-0001");
    git(root, ["worktree", "add", "-q", "--detach", linked, "HEAD"]);
    expect(await joiner(root, { CODEX_THREAD_ID: MAINTAINER }, linked)("sample")).toMatchObject({
      code: EXIT_OK,
      json: { role: "sample", session: { cwd: linked }, skillSync: { linked: true } },
    });
    expect(existsSync(join(root, ".agents", "skills", "coordination-session", "SKILL.md"))).toBe(
      true,
    );
    expect(existsSync(join(linked, ".agents", "skills"))).toBe(false);
    expect(readRegistry(loadLayout(root)).roles.sample).not.toHaveProperty("worktree");
    expect(await run(init, linked, "--app", "sample")).toMatchObject({ code: EXIT_REFUSED });
  });
});

describe("role join refreshes the managed instructions", () => {
  const BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
  const END = "<!-- END coordination-kit: standalone -->";
  const stale = (text: string) =>
    text.replace(/(<!-- BEGIN[^\n]*\r?\n)[\s\S]*?(\r?\n<!-- END)/u, "$1Old section.$2");

  async function joined(root: string) {
    const result = await joiner(root, { CODEX_THREAD_ID: MAINTAINER })("sample");
    expect(result.code, result.err).toBe(EXIT_OK);
    return (result.json as { instructions: { action: string; path: string } }).instructions;
  }

  it("refreshes a stale section in the file's newline style, then leaves it unchanged", async () => {
    const root = fixture();
    await run(init, root, "--app", "sample");
    const path = join(root, "AGENTS.md");
    const current = `# Local\r\n\r\n${readFileSync(path, "utf8").replaceAll("\n", "\r\n")}Tail.\r\n`;
    writeFileSync(path, stale(current));
    expect(readFileSync(path, "utf8")).toContain("Old section.");
    expect(await joined(root)).toEqual({
      action: "update",
      path: join(realpathSync(root), "AGENTS.md"),
    });
    expect(readFileSync(path, "utf8")).toBe(current);
    expect(await joined(root)).toMatchObject({ action: "unchanged" });
    expect(readFileSync(path, "utf8")).toBe(current);
  });

  it("skips a tracked file and one without the section, and reports invalid markers", async () => {
    const root = fixture();
    await run(init, root, "--app", "sample");
    const path = join(root, "AGENTS.md");
    const untouched = async (text: string, action: string) => {
      writeFileSync(path, text);
      expect(await joined(root)).toMatchObject({ action });
      expect(readFileSync(path, "utf8")).toBe(text);
    };
    await untouched("# Local\n", "skipped");
    await untouched(`${BEGIN}\nOld section.\n${BEGIN}\n${END}\n`, "markers-invalid");
    await untouched(`${END}\nOld section.\n${BEGIN}\n`, "markers-invalid");
    const tracked = stale(`${BEGIN}\nNew.\n${END}\n`);
    writeFileSync(path, tracked);
    git(root, ["add", "-f", "AGENTS.md"]);
    expect(await joined(root)).toMatchObject({ action: "skipped" });
    expect(readFileSync(path, "utf8")).toBe(tracked);
    git(root, ["rm", "-q", "--cached", "AGENTS.md"]);
    rmSync(path);
    expect(await joined(root)).toMatchObject({ action: "skipped" });
    expect(existsSync(path)).toBe(false);
  });
});
