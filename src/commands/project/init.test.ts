import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import { loadLayout, validateConfig } from "../../core/configuration/layout.ts";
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

function fixture(initGit = true): string {
  const root = mkdtempSync(join(tmpdir(), "standalone-project-"));
  if (initGit) {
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

/** `join` through the CLI from `root` as the session `env` names. */
function joiner(root: string, env: NodeJS.ProcessEnv, cwd = root) {
  return (...args: string[]) =>
    run(
      (io, _root, argv) => main({ ...io, cwd, env }, argv),
      root,
      "--root",
      root,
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
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "update", path } } },
    });
    const first = readFileSync(path, "utf8");
    expect(first.startsWith(custom)).toBe(true);
    expect(first).toContain("follow the configured review policy");
    expect(first).toContain("skip routine lifecycle skill announcements.");
    expect(first).toContain("Surface meaningful decisions, blockers, approvals, and results");
    expect(existsSync(join(root, "docs", "work"))).toBe(true);
    expect(git(root, ["check-ignore", "--", "AGENTS.md"])).toContain("AGENTS.md");
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "preserve" } } },
    });
    expect(readFileSync(path, "utf8")).toBe(first);
    writeFileSync(
      path,
      `${first.replace("follow the configured review policy", "Stale managed instructions.")}After.\r\n`,
    );
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    expect(readFileSync(path, "utf8")).toBe(`${first}After.\r\n`);
    const brokerEnd = "<!-- END faramir: credentials -->\r\n";
    const overlap = `${first.replace(brokerEnd, "")}${brokerEnd}`;
    writeFileSync(path, overlap);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"instructions-markers-invalid","reason":"overlapping managed instruction sections"}\n',
    });
    expect(readFileSync(path, "utf8")).toBe(overlap);
  });

  it("names join and the work verbs in local instructions and preserves a tracked file", async () => {
    const root = fixture();
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "create" } } },
    });
    const instructions = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(instructions).toContain("run `join sample` once");
    expect(instructions).toContain(`\`coordination-kit --root ${root} COMMAND\``);
    for (const verb of [
      "propose",
      "start",
      "file",
      "ready",
      "ai-review",
      "pr",
      "merge",
      "verify",
      "list",
      "show",
    ]) {
      expect(instructions).toContain(`\`work ${verb}`);
    }
    expect(instructions).not.toMatch(/task |session start|project register|work commit/);
    expect(instructions).toContain(
      "run `work file ID --write`, which\ncreates the item's worktree",
    );
    const several = fixture();
    await run(init, several, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
    expect(readFileSync(join(several, "AGENTS.md"), "utf8")).toContain(
      "Coordination Kit roles: sample/maintainer, sample/reviewer.",
    );
    const other = fixture();
    writeFileSync(join(other, "AGENTS.md"), "# Tracked instructions\n");
    git(other, ["add", "AGENTS.md"]);
    expect(await run(init, other, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "preserve-tracked" } } },
    });
    expect(readFileSync(join(other, "AGENTS.md"), "utf8")).toBe("# Tracked instructions\n");
  });

  it("infers the project ID and points the next steps at join and work", async () => {
    const root = join(fixture(false), "sample-project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    const project = basename(root);
    expect(await run(init, root)).toMatchObject({
      code: EXIT_OK,
      json: {
        project,
        roles: [project],
        scaffold: {
          next: [
            `coordination-kit --root ${root} join ${project}`,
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
      `node '/opt/kit'\\''s tools/dist/cli.js' --root ${root} join ${project}`,
      `node '/opt/kit'\\''s tools/dist/cli.js' --root ${root} work list`,
    ]);
    // Agent shells lose shell functions between commands, so the section names the exact prefix.
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain(
      `\`node '/opt/kit'\\''s tools/dist/cli.js' --root ${root} COMMAND\``,
    );
    expect(readJson(join(root, "coordination-kit.json"))).toEqual({
      apps: { [project]: { path: "." } },
      schema: 2,
    });
  });

  it("scaffolds a placeholder brief per declared role, preserves an existing one and passes check", async () => {
    const root = fixture();
    const brief = (name: string) => join(root, "docs", "roles", `${name}.md`);
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(brief("reviewer"), "# Reviewer\n");
    const args = ["--project", "sample", "--role", "maintainer", "--role", "reviewer"];
    expect(await run(init, root, ...args)).toMatchObject({
      code: EXIT_OK,
      json: {
        scaffold: {
          briefs: [
            { action: "create", path: brief("maintainer"), role: "sample/maintainer" },
            { action: "preserve", path: brief("reviewer"), role: "sample/reviewer" },
          ],
        },
      },
    });
    expect(readJson(join(root, "coordination-kit.json"))).toMatchObject({
      briefRoot: "docs/roles",
    });
    expect(readFileSync(brief("maintainer"), "utf8")).toMatch(/^# sample\/maintainer\n/);
    expect(readFileSync(brief("reviewer"), "utf8")).toBe("# Reviewer\n");
    expect(await run(init, root)).toMatchObject({
      json: { scaffold: { briefs: [{ action: "preserve" }, { action: "preserve" }] } },
    });
    const author = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
    const checked = async (directory: string) => {
      git(directory, ["add", "-A"]);
      git(directory, [...author, "commit", "-qm", "Set up"]);
      return run((io, _root, argv) => main(io, argv), directory, "--root", directory, "check");
    };
    expect(await checked(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });

    // A single-role project needs no brief and no brief root.
    const single = fixture();
    expect(await run(init, single, "--project", "solo")).toMatchObject({
      json: { scaffold: { briefs: [] } },
    });
    expect(readJson(join(single, "coordination-kit.json"))).not.toHaveProperty("briefRoot");
    expect(existsSync(join(single, "docs", "roles"))).toBe(false);
    expect(await checked(single)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  });

  it("validates the inferred name and reuses an existing explicit project ID", async () => {
    const root = join(fixture(false), "Invalid Project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    expect(await run(init, root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("/apps/Invalid Project"),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    expect(await run(init, root)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, project: "sample" },
    });
  });

  it("refuses to initialize a canonical app workspace", async () => {
    const root = fixture();
    const config = {
      apps: {
        example: { name: "Example", path: "../example" },
        workspace: { path: "." },
      },
      schema: 2,
    };
    const configPath = join(root, "coordination-kit.json");
    writeFileSync(configPath, JSON.stringify(config));

    expect(await run(init, root, "--project", "sample")).toEqual({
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
    const varDir = join(root, "var");
    const ignore = join(root, ".gitignore");
    writeFileSync(unrelated, '{"unrelated":true}\n');
    mkdirSync(varDir);
    writeFileSync(join(varDir, "fixture"), "untouched");
    writeFileSync(ignore, `unrelated-pattern\n${IGNORE}`);
    const args = ["--project", "sample-project", "--role", "maintainer", "--role", "reviewer"];
    const roles = ["sample-project/maintainer", "sample-project/reviewer"];
    expect(await run(init, root, ...args)).toMatchObject({
      code: EXIT_OK,
      json: {
        defaultRole: "sample-project/maintainer",
        duplicate: false,
        project: "sample-project",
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
    expect(await run(init, root, "--project", "sample-project")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, revision: 1 },
    });
    expect(await run(init, root, "--project", "different")).toMatchObject({ code: EXIT_REFUSED });
    expect(
      [layout.configFile, layout.registryFile, ignore].map((path) => readFileSync(path)),
    ).toEqual(before);
  });

  it("refuses a state folder Git does not ignore and never writes .gitignore", async () => {
    const root = fixture();
    const ignore = join(root, ".gitignore");
    writeFileSync(ignore, "/.worktrees/\nbuild/\n");
    expect(await run(init, root, "--project", "sample")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"state-not-ignored","reason":"add /.coordination-kit/ to .gitignore"}\n',
      json: null,
    });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(readFileSync(ignore, "utf8")).toBe("/.worktrees/\nbuild/\n");

    const bare = fixture();
    rmSync(join(bare, ".gitignore"));
    expect(await run(init, bare, "--project", "sample")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(bare, ".gitignore"))).toBe(false);
  });

  it("writes no forge integration and leaves an ignored config to the user", async () => {
    const root = fixture();
    writeFileSync(join(root, ".gitignore"), `${IGNORE}*.json\n`);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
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
      expect(await run(init, root, "--project", "sample", ...args), args[0]).toMatchObject({
        code: EXIT_USAGE,
      });
    }
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    // Outside a Git checkout, Git itself fails.
    expect(await run(init, fixture(false), "--project", "sample")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("coordination-kit: git-failed: "),
    });
    const target = fixture();
    symlinkSync(target, join(root, ".coordination-kit"), "dir");
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(target, "registry.json"))).toBe(false);
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);

    const managed = fixture();
    writeFileSync(join(managed, "config.json"), "{}");
    mkdirSync(join(managed, "var"));
    writeFileSync(join(managed, "var", "registry.json"), "{}");
    expect(await run(init, managed, "--project", "sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"workspace-state-conflict"}\n',
    });
    expect(existsSync(join(managed, ".coordination-kit"))).toBe(false);
  });

  it("preserves a pending initial configuration and refuses independently tracked runtime paths", async () => {
    const root = fixture();
    const configPath = join(root, "coordination-kit.json");
    const config = '{"schema":2,"apps":{"sample":{"path":"."}}}';
    writeFileSync(configPath, config);
    expect(await run(init, root, "--project", "other")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, revision: 1 },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);

    const tracked = fixture();
    rmSync(join(tracked, ".gitignore"));
    mkdirSync(join(tracked, ".coordination-kit"));
    writeFileSync(join(tracked, ".coordination-kit", "fixture"), "tracked");
    git(tracked, ["add", "--", ".coordination-kit/fixture"]);
    expect(await run(init, tracked, "--project", "sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"state-dir-tracked"}\n',
    });
  });

  it("validates optional forge, branch and remote settings", () => {
    const minimum = {
      apps: { project: { path: "." } },
      review: [{ type: "pr" }],
      schema: 2,
    };
    expect(
      validateConfig({
        ...minimum,
        defaultBranch: "release/trunk",
        remote: "upstream",
        requiredChecks: ["CI / unit"],
        review: [{ mergeMethod: "squash", type: "pr" }],
      }),
    ).toMatchObject({ defaultBranch: "release/trunk", remote: "upstream" });
    for (const patch of [
      { review: "chat" },
      {
        review: [
          {
            reviewers: [{ model: "fixture", name: "correctness", skill: "review.md" }],
            blockOnFail: true,
            maxRounds: 1,
            type: "ai",
          },
        ],
      },
      { defaultBranch: "release/../trunk" },
      { remote: "-fetch" },
      // The remote URL names the forge and project.
      { integration: { provider: "github", repository: "group/repo" } },
      { integration: { hostname: "gitlab.example.invalid" } },
      { integration: { mergeMethod: "fast-forward" } },
      { review: [{ mergeMethod: "fast-forward", type: "pr" }] },
    ]) {
      expect(() => validateConfig({ ...minimum, ...patch })).toThrow(
        "coordination-kit.json is invalid",
      );
    }
  });
});

describe("standalone join", () => {
  it.each([
    ["CODEX_THREAD_ID", "codex", ".agents", ".claude"],
    ["CLAUDE_CODE_SESSION_ID", "claude", ".claude", ".agents"],
  ])(
    "binds the sole role from a %s session and syncs the managed set for that harness",
    async (variable, harness, installed, other) => {
      const root = fixture();
      await run(init, root, "--project", "sample");
      const join_ = joiner(root, { [variable]: MAINTAINER });
      expect(await join_("sample")).toMatchObject({
        code: EXIT_OK,
        json: {
          bound: true,
          conversation: MAINTAINER,
          harness,
          role: "sample",
          skillSync: { status: "synced" },
        },
      });
      for (const skill of [
        "agent-cleanup",
        "coordination-lifecycle",
        "coordination-session",
        "coordination-status",
        "coordination-work-review",
      ]) {
        expect(existsSync(join(root, installed, "skills", skill, "SKILL.md"))).toBe(true);
      }
      expect(existsSync(join(root, installed, "skills", ".coordination-kit.json"))).toBe(true);
      for (const skill of ["handoff", "recovery"]) {
        expect(existsSync(join(root, installed, "skills", `coordination-${skill}`))).toBe(false);
      }
      expect(existsSync(join(root, other, "skills"))).toBe(false);
      expect(readRegistry(loadLayout(root)).roles.sample).toMatchObject({
        conversations: { [harness]: MAINTAINER },
      });
      expect(await join_()).toMatchObject({ code: EXIT_OK, json: { bound: false } });
    },
  );

  it("syncs skills into the primary checkout even when joined from a linked worktree", async () => {
    const root = fixture();
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    git(root, [...identity, "commit", "--allow-empty", "-qm", "Initial"]);
    await run(init, root, "--project", "sample");
    const worktree = join(root, ".worktrees", "sample-0001");
    git(root, ["worktree", "add", "-q", "--detach", worktree, "HEAD"]);
    const joined = await joiner(root, { CODEX_THREAD_ID: MAINTAINER }, worktree)("sample");
    expect(joined).toMatchObject({ code: EXIT_OK, json: { skillSync: { status: "synced" } } });
    expect(existsSync(join(root, ".agents", "skills", ".coordination-kit.json"))).toBe(true);
    expect(existsSync(join(worktree, ".agents", "skills"))).toBe(false);
  });

  it("binds and reports an untouched unmanaged skill conflict", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample");
    const path = join(root, ".agents", "skills", "coordination-lifecycle");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "Local lifecycle.\n");
    const result = await joiner(root, { CODEX_THREAD_ID: MAINTAINER })("sample");
    expect(result).toMatchObject({
      code: EXIT_OK,
      json: {
        conversation: MAINTAINER,
        skillSync: { conflicts: [{ reason: "unmanaged-bytes" }], status: "conflict" },
      },
    });
    expect(readRegistry(loadLayout(root)).roles.sample?.conversations.codex).toBe(MAINTAINER);
    expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("Local lifecycle.\n");
    expect(existsSync(join(root, ".agents", "skills", "coordination-status"))).toBe(false);
  });

  it("refuses a plain shell and an ambiguous session without changing the registry", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample");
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
    await run(init, root, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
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
      err: '{"error":"role-bound","reason":"take it over with join --replace"}\n',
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
    await run(init, root, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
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

  it("joins from a linked worktree with the primary checkout as the root", async () => {
    const root = fixture();
    git(root, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "Initial",
    ]);
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    const linked = join(root, "linked");
    git(root, ["worktree", "add", "--detach", linked, "HEAD"]);
    expect(await joiner(root, { CODEX_THREAD_ID: MAINTAINER }, linked)("sample")).toMatchObject({
      code: EXIT_OK,
      json: { role: "sample", session: { cwd: linked } },
    });
    expect(readRegistry(loadLayout(root)).roles.sample).not.toHaveProperty("worktree");
    expect(await run(init, linked, "--project", "sample")).toMatchObject({ code: EXIT_REFUSED });
  });
});
