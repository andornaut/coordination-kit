import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { validateStandaloneConfig } from "../../core/configuration/standalone.ts";
import { stateRoot } from "../../core/configuration/stateRoot.ts";
import { readJson } from "../../core/files/durable.ts";
import { systemGit } from "../../core/git.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { setHold } from "../../store/decisions/questions.ts";
import { init, projectRegister } from "./init.ts";
import { taskApprove, taskPropose, taskShow, taskStart, taskWorkFile } from "./tasks.ts";

const MAINTAINER = "00000000-0000-4000-8000-000000000001";
const REVIEWER = "00000000-0000-4000-8000-000000000002";
const git = systemGit({});

function fixture(initGit = true): string {
  const root = mkdtempSync(join(tmpdir(), "standalone-project-"));
  if (initGit) {
    git(root, ["init", "-q", "-b", "main"]);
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

describe("standalone init", () => {
  it("registers only an unambiguous native session for the configured role", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample", "--role", "builder");
    const register = (env: NodeJS.ProcessEnv, ...args: string[]) =>
      run((io, repo, argv) => projectRegister({ ...io, env }, repo, argv), root, ...args);
    const both = { CLAUDE_CODE_SESSION_ID: REVIEWER, CODEX_THREAD_ID: MAINTAINER };
    expect((await register(both)).code).toBe(EXIT_USAGE);
    expect((await register({ CODEX_THREAD_ID: "malformed" })).code).toBe(EXIT_USAGE);
    expect(readRegistry(loadLayout(root)).revision).toBe(1);
    expect(await register({ CLAUDE_CODE_SESSION_ID: REVIEWER })).toMatchObject({
      code: EXIT_OK,
      json: { role: "builder", harness: "claude", nativeId: REVIEWER, revision: 2 },
    });
    expect(await register(both, "--harness", "claude")).toMatchObject({
      json: { duplicate: true },
    });
    expect(await register(both, "--native-id", REVIEWER)).toMatchObject({
      json: { duplicate: true },
    });
    expect((await register(both, "--harness", "codex")).code).toBe(EXIT_INVALID);
  });
  it("previews without writes, then updates only its local managed section", async () => {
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
    expect(await run(init, root, "--project", "sample", "--preview")).toMatchObject({
      code: EXIT_OK,
      json: { preview: true, scaffold: { instructions: { action: "update", path } } },
    });
    expect(readFileSync(path, "utf8")).toBe(custom);
    for (const name of ["docs", "coordination-kit.json", ".coordination-kit", ".gitignore"]) {
      expect(existsSync(join(root, name))).toBe(false);
    }
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    const first = readFileSync(path, "utf8");
    expect(first.startsWith(custom)).toBe(true);
    expect(first).toContain("Review policy: off.");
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
      `${first.replace("Review policy: off.", "Stale managed instructions.")}After.\r\n`,
    );
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    expect(readFileSync(path, "utf8")).toBe(`${first}After.\r\n`);
    const brokerEnd = "<!-- END faramir: credentials -->\r\n";
    const overlap = `${first.replace(brokerEnd, "")}${brokerEnd}`;
    writeFileSync(path, overlap);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("overlapping managed instruction sections"),
    });
    expect(readFileSync(path, "utf8")).toBe(overlap);
  });

  it("creates local instructions and preserves an independently tracked file", async () => {
    const root = fixture();
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "create" } } },
    });
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("task work-file ID --write");
    const other = fixture();
    writeFileSync(join(other, "AGENTS.md"), "# Tracked instructions\n");
    git(other, ["add", "AGENTS.md"]);
    expect(await run(init, other, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "preserve-tracked" } } },
    });
    expect(readFileSync(join(other, "AGENTS.md"), "utf8")).toBe("# Tracked instructions\n");
  });

  it.each([
    ["codex", ".agents", ".claude"],
    ["claude", ".claude", ".agents"],
  ])(
    "installs the managed set only for the registered %s harness",
    async (harness, installed, other) => {
      const root = fixture();
      await run(init, root, "--project", "sample");
      expect(
        await run(
          projectRegister,
          root,
          "--role",
          "maintainer",
          "--harness",
          harness,
          "--native-id",
          MAINTAINER,
        ),
      ).toMatchObject({
        code: EXIT_OK,
        json: { harness, skillSync: { status: "synced" } },
      });
      for (const skill of ["lifecycle", "status"]) {
        expect(
          existsSync(join(root, installed, "skills", `coordination-${skill}`, "SKILL.md")),
        ).toBe(true);
      }
      expect(existsSync(join(root, installed, "skills", ".coordination-kit.json"))).toBe(true);
      for (const skill of ["session", "handoff", "recovery"]) {
        expect(existsSync(join(root, installed, "skills", `coordination-${skill}`))).toBe(false);
      }
      expect(existsSync(join(root, installed, "skills", "agent-cleanup"))).toBe(false);
      expect(existsSync(join(root, other, "skills"))).toBe(false);
    },
  );

  it("registers the binding and reports an untouched unmanaged skill conflict", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample");
    const path = join(root, ".agents", "skills", "coordination-lifecycle");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "Local lifecycle.\n");
    const result = await run(
      projectRegister,
      root,
      "--role",
      "maintainer",
      "--harness",
      "codex",
      "--native-id",
      MAINTAINER,
    );
    expect(result).toMatchObject({
      code: EXIT_OK,
      json: { nativeId: MAINTAINER, skillSync: { status: "conflict" } },
    });
    expect(result.err).toContain("skills sync conflict");
    expect(readRegistry(loadLayout(root)).roles.maintainer?.conversations.codex).toBe(MAINTAINER);
    expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("Local lifecycle.\n");
    expect(existsSync(join(root, ".agents", "skills", "coordination-status"))).toBe(false);
  });

  it("infers the project ID and supports tasks immediately after bare init", async () => {
    const root = join(fixture(false), "sample-project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    expect(await run(init, root, "--preview")).toMatchObject({
      code: EXIT_OK,
      json: {
        scaffold: {
          next: expect.arrayContaining([expect.stringContaining("task propose")]),
          routedSessionSetup: expect.arrayContaining([expect.stringContaining("session start")]),
        },
      },
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root)).toMatchObject({
      code: EXIT_OK,
      json: { project: basename(root), roles: ["maintainer"] },
    });
    expect(readJson(join(root, "coordination-kit.json"))).toMatchObject({ review: "off" });
    expect(
      await run(taskPropose, root, "fix", "--title", "Fix input", "--scope", "Reject blanks."),
    ).toMatchObject({
      code: EXIT_OK,
      json: {
        task: {
          owner: "maintainer",
          proposal: { actor: { nativeId: null, role: "maintainer" } },
        },
      },
    });

    expect(await run(taskStart, root, "fix")).toMatchObject({
      code: EXIT_OK,
      json: { task: { start: { actor: { nativeId: null, role: "maintainer" } } } },
    });
    expect(await run(taskShow, root, "fix")).toMatchObject({
      code: EXIT_OK,
      json: {
        task: {
          approval: null,
          state: "in-progress",
        },
      },
    });
    let file = "";
    expect(
      await run(
        (io, repo, argv) => taskWorkFile({ ...io, out: (text) => (file += text) }, repo, argv),
        root,
        "fix",
      ),
    ).toMatchObject({ code: EXIT_OK });
    expect(file).toContain("Started:");
    expect(file).toContain("## Scope");
    expect(file).toContain("Reject blanks.");
  });

  it("honours the holds of both the assigned owner and the project maintainer", async () => {
    const root = fixture();
    await run(
      init,
      root,
      "--project",
      "sample",
      "--role",
      "maintainer",
      "--role",
      "reviewer",
      "--role",
      "observer",
    );
    const propose = (id: string) =>
      run(taskPropose, root, id, "--owner", "reviewer", "--title", "Review", "--scope", "Check.");
    const approve = (id: string) => run(taskApprove, root, id, "--approval", `chat:${id}`);
    const approved = async (id: string) => {
      expect(await propose(id)).toMatchObject({
        code: EXIT_OK,
        json: { task: { owner: "reviewer", proposal: { actor: { role: "maintainer" } } } },
      });
      expect(await approve(id)).toMatchObject({ code: EXIT_OK });
    };
    await approved("first");
    await approved("second");
    expect(await run(taskStart, root, "first")).toMatchObject({
      code: EXIT_OK,
      json: { task: { start: { actor: { nativeId: null, role: "reviewer" } } } },
    });
    expect(
      await run(
        taskPropose,
        root,
        "third",
        "--owner",
        "reviewer",
        "--role",
        "reviewer",
        "--title",
        "Third",
        "--scope",
        "Test",
      ),
    ).toMatchObject({
      code: EXIT_OK,
      json: { task: { proposal: { actor: { nativeId: null, role: "reviewer" } } } },
    });
    const observer = "00000000-0000-4000-8000-000000000003";
    expect(
      await run(
        projectRegister,
        root,
        "--role",
        "observer",
        "--harness",
        "codex",
        "--native-id",
        observer,
      ),
    ).toMatchObject({ code: EXIT_OK });
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(root));
    try {
      setHold(
        store,
        { nativeId: REVIEWER, role: "reviewer" },
        {
          id: "reviewer-hold",
          reason: "Waiting for input",
          scope: "role",
        },
      );
      setHold(
        store,
        { nativeId: MAINTAINER, role: "maintainer" },
        {
          id: "maintainer-hold",
          reason: "Waiting for decision",
          scope: "role",
        },
      );
    } finally {
      store.close();
    }
    expect(await run(taskStart, root, "second")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("project-role-held"),
    });
    expect(
      await run(taskApprove, root, "second", "--approval", "chat:second", "--native-id", observer),
    ).toMatchObject({ code: EXIT_INVALID, err: expect.stringContaining("project-role-held") });
  });

  it("validates the inferred name and reuses an existing explicit project ID", async () => {
    const root = join(fixture(false), "Invalid Project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    expect(await run(init, root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("/project/id"),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    expect(await run(init, root)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, project: "sample" },
    });
  });

  it.each(["config.json", "coordination-kit.json"])(
    "refuses to initialize an app workspace configured in %s",
    async (name) => {
      const root = fixture();
      const config = {
        apps: { example: { name: "Example", path: "../example", roles: ["operator"] } },
        kits: {},
        permissions: {},
        schema: 1,
        sharedRoles: [],
        timezone: "UTC",
        wakeMinutes: [],
      };
      const configPath = join(root, name);
      writeFileSync(configPath, JSON.stringify(config));

      expect(await run(init, root, "--project", "sample")).toEqual({
        code: EXIT_INVALID,
        err: "coordination-kit: this checkout already has a shared workspace layout\n",
        json: null,
      });
      expect(loadLayout(root).mode).toBe("app");
      expect(readFileSync(configPath, "utf8")).toBe(JSON.stringify(config));
      expect(existsSync(join(root, "coordination-kit.json"))).toBe(
        name === "coordination-kit.json",
      );
      expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
      expect(existsSync(join(root, ".gitignore"))).toBe(false);
    },
  );

  it("refuses linked task roots and reports missing tasks without a native caller", async () => {
    const root = fixture();
    const cli: Handler = (io, _root, args) => main(io, args);
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    expect(await run(cli, root, "task", "start", "task-001")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: project-task-missing\n",
    });
    expect(existsSync(join(root, ".coordination-kit", "coordination.db"))).toBe(false);

    git(root, ["add", "coordination-kit.json", ".gitignore"]);
    git(root, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-qm",
      "init",
    ]);
    const parent = mkdtempSync(join(tmpdir(), "standalone-linked-"));
    const linked = join(parent, "worktree");
    git(root, ["worktree", "add", "--detach", linked, "HEAD"]);
    const refusal = {
      code: EXIT_INVALID,
      err: "coordination-kit: project-primary-root-required: use --root with the primary checkout\n",
      json: null,
    };
    expect(await run(cli, linked, "task", "list")).toEqual(refusal);
    expect(await run(cli, linked, "task", "start", "task-001")).toEqual(refusal);
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    expect(await run(cli, linked, "task", "list", "--root", root)).toMatchObject({
      code: EXIT_OK,
      json: { tasks: [] },
    });
  });

  it("registers a role added to an existing project configuration", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample");
    const config = join(root, "coordination-kit.json");
    writeFileSync(
      config,
      JSON.stringify({
        project: { id: "sample", roles: ["maintainer", "constructor"] },
        review: "off",
        schema: 1,
      }),
    );
    const result = await run(
      projectRegister,
      root,
      "--role",
      "constructor",
      "--harness",
      "codex",
      "--native-id",
      REVIEWER,
    );
    expect(result).toMatchObject({ code: EXIT_OK, json: { revision: 2, role: "constructor" } });
    const roles = readRegistry(loadLayout(root)).roles;
    expect(Object.hasOwn(roles, "constructor")).toBe(true);
    expect(roles.constructor).toMatchObject({ conversations: { codex: REVIEWER } });
  });

  it("scaffolds scoped Git files, leaves unrelated config and state intact and repeats unchanged", async () => {
    const root = fixture();
    const unrelated = join(root, "config.json");
    const varDir = join(root, "var");
    const ignore = join(root, ".gitignore");
    writeFileSync(unrelated, '{"unrelated":true}\n');
    mkdirSync(varDir);
    writeFileSync(join(varDir, "fixture"), "untouched");
    writeFileSync(ignore, "unrelated-pattern");

    const args = ["--project", "sample-project", "--role", "maintainer", "--role", "reviewer"];
    expect(await run(init, root, ...args)).toMatchObject({
      code: EXIT_OK,
      json: {
        duplicate: false,
        project: "sample-project",
        revision: 1,
        roles: ["maintainer", "reviewer"],
      },
    });
    expect(readFileSync(ignore, "utf8")).toBe("unrelated-pattern\n/.coordination-kit/\n");
    expect(readFileSync(unrelated, "utf8")).toBe('{"unrelated":true}\n');
    expect(readFileSync(join(varDir, "fixture"), "utf8")).toBe("untouched");
    const layout = loadLayout(root);
    expect(layout).toMatchObject({
      config: { games: {}, kits: {}, sharedRoles: ["maintainer", "reviewer"], wakeMinutes: [] },
      configFile: join(root, "coordination-kit.json"),
      project: {
        project: { id: "sample-project", roles: ["maintainer", "reviewer"] },
        review: "off",
        schema: 1,
      },
      varDir: join(root, ".coordination-kit"),
    });
    expect(stateRoot(layout)).toBe(layout.varDir);
    expect(readRegistry(layout)).toMatchObject({
      roles: {
        maintainer: { conversations: {}, worktree: "." },
        reviewer: { conversations: {}, worktree: "." },
      },
    });
    expect(git(root, ["check-ignore", "--", ".coordination-kit/registry.json"])).toContain(
      ".coordination-kit/registry.json",
    );
    expect(git(root, ["ls-files", "--", "coordination-kit.json"])).toBe("");
    const before = [layout.configFile, layout.registryFile, ignore].map((path) =>
      readFileSync(path),
    );
    expect(await run(init, root, "--project", "sample-project")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, revision: 1 },
    });
    expect(await run(init, root, "--project", "different")).toMatchObject({ code: EXIT_INVALID });
    expect(
      [layout.configFile, layout.registryFile, ignore].map((path) => readFileSync(path)),
    ).toEqual(before);
  });

  it("creates a default role, stores provider options and keeps the new config visible to Git", async () => {
    const root = fixture();
    writeFileSync(join(root, ".gitignore"), "*.json\n");
    expect(
      await run(
        init,
        root,
        "--project",
        "sample",
        "--review",
        "pr",
        "--provider",
        "gitlab",
        "--repository",
        "group/subgroup/repo",
      ),
    ).toMatchObject({ code: EXIT_OK, json: { roles: ["maintainer"] } });
    const config = readJson(join(root, "coordination-kit.json"));
    expect(config).toMatchObject({
      integration: { provider: "gitlab", repository: "group/subgroup/repo" },
      project: { id: "sample", roles: ["maintainer"] },
      review: "pr",
    });
    expect(git(root, ["status", "--porcelain"])).toContain("?? coordination-kit.json");
    expect(git(root, ["status", "--porcelain"])).not.toContain(".coordination-kit/");
  });

  it("rejects invalid input and existing managed or symlinked state before overwriting", async () => {
    const root = fixture();
    expect(await run(init, root, "--project", "sample", "--provider", "github")).toMatchObject({
      code: EXIT_USAGE,
    });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(await run(init, fixture(false), "--project", "sample")).toMatchObject({
      code: EXIT_INVALID,
    });
    const target = fixture();
    symlinkSync(target, join(root, ".coordination-kit"), "dir");
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_INVALID });
    expect(existsSync(join(target, "registry.json"))).toBe(false);
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);

    const managed = fixture();
    writeFileSync(join(managed, "config.json"), "{}");
    mkdirSync(join(managed, "var"));
    writeFileSync(join(managed, "var", "registry.json"), "{}");
    expect(await run(init, managed, "--project", "sample")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("already has a shared workspace layout"),
    });
    expect(existsSync(join(managed, ".coordination-kit"))).toBe(false);
  });

  it("preserves a pending initial configuration and refuses independently tracked runtime paths", async () => {
    const root = fixture();
    const configPath = join(root, "coordination-kit.json");
    const config = '{"schema":1,"project":{"id":"sample","roles":["maintainer"]},"review":"off"}';
    writeFileSync(configPath, config);
    expect(await run(init, root, "--project", "other")).toMatchObject({ code: EXIT_INVALID });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, revision: 1 },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);

    const tracked = fixture();
    mkdirSync(join(tracked, ".coordination-kit"));
    writeFileSync(join(tracked, ".coordination-kit", "fixture"), "tracked");
    git(tracked, ["add", "--", ".coordination-kit/fixture"]);
    expect(await run(init, tracked, "--project", "sample")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("already contains tracked files"),
    });
  });

  it("validates optional forge, branch and remote settings", () => {
    const minimum = { project: { id: "project", roles: ["maintainer"] }, review: "pr", schema: 1 };
    expect(
      validateStandaloneConfig({
        ...minimum,
        defaultBranch: "release/trunk",
        integration: {
          hostname: "gitlab.example.invalid",
          provider: "gitlab",
          repository: "group/subgroup/repo",
          requiredChecks: ["CI / unit"],
        },
        remote: "upstream",
      }),
    ).toMatchObject({ defaultBranch: "release/trunk", remote: "upstream" });
    for (const patch of [
      { defaultBranch: "release/../trunk" },
      { remote: "-fetch" },
      { integration: { provider: "github", repository: "group/subgroup/repo" } },
      {
        integration: {
          hostname: "https://gitlab.example.invalid",
          provider: "gitlab",
          repository: "a/b",
        },
      },
    ]) {
      expect(() => validateStandaloneConfig({ ...minimum, ...patch })).toThrow(
        "coordination-kit.json is invalid",
      );
    }
  });
});

describe("standalone project register", () => {
  it("records exact revisions and prevents replacing or duplicating bindings", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
    const maintainer = ["--role", "maintainer", "--harness", "codex", "--native-id", MAINTAINER];
    expect(
      await run(projectRegister, root, ...maintainer, "--native-project-id", "session-project"),
    ).toMatchObject({ code: EXIT_OK, json: { duplicate: false, revision: 2, worktree: "." } });
    expect(await run(projectRegister, root, ...maintainer)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, revision: 2 },
    });
    const reviewer = ["--role", "reviewer", "--harness", "claude", "--native-id"];
    expect(await run(projectRegister, root, ...reviewer, MAINTAINER)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("already bound to another role"),
    });
    expect(
      await run(projectRegister, root, ...reviewer, REVIEWER, "--native-project-id", "unrelated"),
    ).toMatchObject({ code: EXIT_INVALID, err: expect.stringContaining("already in use") });
    expect(await run(projectRegister, root, ...reviewer, REVIEWER)).toMatchObject({
      code: EXIT_OK,
      json: { revision: 3 },
    });
    expect(
      await run(
        projectRegister,
        root,
        "--role",
        "maintainer",
        "--harness",
        "claude",
        "--native-id",
        MAINTAINER,
      ),
    ).toMatchObject({ code: EXIT_INVALID });
    expect(readRegistry(loadLayout(root))).toMatchObject({
      host: { nativeProjectId: "session-project" },
      revision: 3,
      roles: {
        maintainer: { conversations: { codex: MAINTAINER }, harness: "codex" },
        reviewer: { conversations: { claude: REVIEWER }, harness: "claude" },
      },
    });
  });

  it("derives the caller checkout from a nested directory in a linked worktree", async () => {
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
    const nested = join(linked, "nested");
    mkdirSync(nested);
    const register = (cwd: string, ...args: string[]) =>
      run(
        (io, _, argv) => main({ ...io, cwd, env: { CODEX_THREAD_ID: MAINTAINER } }, argv),
        root,
        "--repository-root",
        root,
        "project",
        "register",
        ...args,
      );
    expect(await register(nested)).toMatchObject({
      code: EXIT_OK,
      json: { worktree: "linked", duplicate: false },
    });
    expect(await register(linked)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await register(root)).toMatchObject({ code: EXIT_INVALID });
    expect(await register(root, "--worktree", "linked")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    expect(readRegistry(loadLayout(root)).roles.maintainer?.worktree).toBe("linked");
  });

  it("requires an explicit worktree outside the project's checkouts", async () => {
    const root = fixture();
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    const register = (cwd: string, ...args: string[]) =>
      run(
        (io, repo, argv) =>
          projectRegister({ ...io, cwd, env: { CODEX_THREAD_ID: MAINTAINER } }, repo, argv),
        root,
        ...args,
      );
    const unrelated = fixture();
    const outside = fixture(false);
    const denied = { code: EXIT_USAGE, err: expect.stringContaining("--worktree") };
    expect(await register(unrelated)).toMatchObject(denied);
    expect(await register(outside)).toMatchObject(denied);
    expect(readRegistry(loadLayout(root)).revision).toBe(1);
    expect(await register(outside, "--worktree", ".")).toMatchObject({
      code: EXIT_OK,
      json: { worktree: ".", revision: 2 },
    });
  });

  it("accepts an in-repository linked checkout and rejects an unrelated or nested target", async () => {
    const root = fixture();
    git(root, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "Start the project",
    ]);
    await run(init, root, "--project", "sample");
    const path = join(root, "linked");
    git(root, ["worktree", "add", "-qb", "worker", path]);
    const args = ["--role", "maintainer", "--harness", "codex", "--native-id", MAINTAINER];
    mkdirSync(join(path, "nested"));
    expect(await run(projectRegister, root, ...args, "--worktree", "linked/nested")).toMatchObject({
      code: EXIT_INVALID,
    });
    expect(await run(projectRegister, root, ...args, "--worktree", fixture())).toMatchObject({
      code: EXIT_USAGE,
    });
    expect(await run(projectRegister, root, ...args, "--worktree", "linked")).toMatchObject({
      code: EXIT_OK,
      json: { worktree: "linked" },
    });
    expect(await run(init, path, "--project", "sample")).toMatchObject({ code: EXIT_INVALID });
  });
});

describe("standalone project role defaults", () => {
  const registration = ["--harness", "codex", "--native-id", MAINTAINER];
  const proposal = [
    "task-0001",
    "--native-id",
    MAINTAINER,
    "--title",
    "Check the workflow",
    "--scope",
    "Check the project inputs.",
  ];

  it("uses the sole configured role and still rejects invalid explicit roles", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample", "--role", "builder");
    expect(await run(projectRegister, root, "--native-id", MAINTAINER)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--harness"),
    });
    expect(await run(projectRegister, root, "--harness", "codex")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--native-id"),
    });
    expect(await run(projectRegister, root, ...registration)).toMatchObject({
      code: EXIT_OK,
      json: { role: "builder" },
    });
    expect(await run(projectRegister, root, ...registration, "--role", "builder")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, role: "builder" },
    });
    expect(await run(projectRegister, root, ...registration, "--role", "")).toMatchObject({
      code: EXIT_INVALID,
    });
    expect(await run(projectRegister, root, ...registration, "--role", "maintainer")).toMatchObject(
      {
        code: EXIT_INVALID,
      },
    );
    expect(await run(taskPropose, root, ...proposal, "--owner", "")).toMatchObject({
      code: EXIT_USAGE,
    });
    expect(await run(taskPropose, root, ...proposal, "--owner", "maintainer")).toMatchObject({
      code: EXIT_INVALID,
    });
    expect(await run(taskPropose, root, ...proposal)).toMatchObject({
      code: EXIT_OK,
      json: { task: { owner: "builder" } },
    });
  });

  it("requires an explicit selection when several roles are configured", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
    expect(await run(projectRegister, root, ...registration)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--role"),
    });
    expect(await run(projectRegister, root, ...registration, "--role", "maintainer")).toMatchObject(
      { code: EXIT_OK },
    );
    expect(await run(taskPropose, root, ...proposal)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--owner"),
    });
    expect(await run(taskPropose, root, ...proposal, "--owner", "maintainer")).toMatchObject({
      code: EXIT_OK,
      json: { task: { owner: "maintainer" } },
    });
  });
});
