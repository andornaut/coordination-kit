import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { readJson } from "../../core/files/durable.ts";
import { systemGit } from "../../core/git.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { CALLER_UNBOUND, refusalLine } from "../../testCli.ts";
import { init } from "./init.ts";

const MAINTAINER = "00000000-0000-4000-8000-000000000001";
const REVIEWER = "00000000-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000003";
const git = systemGit({});

/** The rule a user adds so Git ignores every kit's state folder; `init` never writes it. */
const IGNORE = "/.*-kit/\n";

/** A project directory, a Git repository unless `plain`. */
function fixture(plain = false): string {
  const root = scratchDirectory("single-project-");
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
    {
      cwd: root,
      env: {},
      format: "json",
      err: (line) => (err += line),
      out: (line) => (out += line),
    },
    root,
    args,
  );
  return { code, err, json: out === "" ? null : (JSON.parse(out) as unknown) };
}

/** `session join` through the CLI from `root` as the session `env` names. */
function joiner(root: string, env: NodeJS.ProcessEnv, cwd = root) {
  return (...args: string[]) =>
    run(
      (io, _root, argv) => main({ ...io, cwd, env }, ["--format=json", ...argv]),
      root,
      "--workspace",
      root,
      "session",
      "join",
      ...args,
    );
}

describe("single-project init", () => {
  it("neither reads nor writes AGENTS.md, and gives the command with which an agent joins", async () => {
    const root = fixture();
    const own = "# Mine\n";
    writeFileSync(join(root, "AGENTS.md"), own);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { join: `coordination-kit --workspace ${root} session join sample` },
    });
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(own);
    expect(readFileSync(join(root, ".git/info/exclude"), "utf8")).toMatch(/\/\.worktrees\/\n$/u);
    expect(git(root, ["status", "--porcelain"])).toContain("?? AGENTS.md");
  });

  it("infers the project ID and points the next steps at check and session start", async () => {
    const root = join(fixture(true), "sample-project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    const project = basename(root);
    const invalid = await run(init, root, "--short", "DO_NOT_PRINT");
    expect(invalid).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        "--short SHORT: must be at most 8 characters and use lowercase letters, digits, dashes and underscores",
      ),
    });
    expect(invalid.err).not.toContain("DO_NOT_PRINT");
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--short", "sample")).toMatchObject({
      code: EXIT_OK,
      json: {
        project,
        roles: [project],
        scaffold: {
          next: [
            `coordination-kit --workspace ${root} check`,
            `coordination-kit --workspace ${root} session start --harness HARNESS`,
          ],
        },
      },
    });
    // An installed package with another kit beside it, which no command names; a path
    // with a quote is quoted for a shell.
    const modules = join(fixture(), "kit's modules", "@andornaut");
    const kit = (name: string, description: string) => {
      mkdirSync(join(modules, name, "dist"), { recursive: true });
      writeFileSync(
        join(modules, name, "package.json"),
        JSON.stringify({ bin: { [name]: "dist/cli.js" }, description }),
      );
      return `node '${join(modules, name, "dist/cli.js").replaceAll("'", "'\\''")}'`;
    };
    const ck = kit("coordination-kit", "Roles and messages.");
    kit("delivery-kit", "Scheduled delivery.");
    const entry = join(modules, "coordination-kit", "dist/cli.js");
    let out = "";
    await init(
      { cwd: root, entry, env: {}, format: "json", err: () => {}, out: (line) => (out += line) },
      root,
      [],
    );
    expect(JSON.parse(out).scaffold.next).toEqual([
      `${ck} --workspace ${root} check`,
      `${ck} --workspace ${root} session start --harness HARNESS`,
    ]);
    expect(readJson(join(root, "coordination-kit.json"))).toEqual({
      projects: { [project]: { path: ".", short: "sample" } },
      schema: 4,
    });
  });

  it("sets up a long project ID without labels and repeats", async () => {
    const root = fixture();
    const id = "a".repeat(40);
    for (let round = 0; round < 2; round++) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(init, root, "--project", id)).toMatchObject({
        code: EXIT_OK,
        json: { project: id },
      });
    }
    expect(readJson(join(root, "coordination-kit.json"))).toEqual({
      projects: { [id]: { path: ".", short: "aaaaaaaa" } },
      schema: 4,
    });
    expect(loadLayout(root).config.projects[id]).toMatchObject({ name: id, short: "aaaaaaaa" });
  });

  it("limits explicit short and display names and preserves them on retry", async () => {
    const root = fixture();
    const id = "a".repeat(33);
    const name = "N".repeat(32);
    expect(
      await run(init, root, "--project", id, "--short", "ninechars", "--name", name),
    ).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        "--short SHORT: must be at most 8 characters and use lowercase letters, digits, dashes and underscores",
      ),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(
      await run(init, root, "--project", id, "--short", "project", "--name", name),
    ).toMatchObject({
      code: EXIT_OK,
      json: { project: id, roles: [id] },
    });
    expect(loadLayout(root).config.projects[id]).toMatchObject({
      name,
      short: "project",
      roles: [id],
    });
    expect(await run(init, root)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await run(init, root, "--short", "other", "--name", "Other")).toEqual({
      code: EXIT_REFUSED,
      err: `${JSON.stringify({
        error: "init-config-conflict",
        reason:
          "--name differs from the configured name in coordination-kit.json: omit it; " +
          "--short differs from the configured short name in coordination-kit.json: omit it",
      })}\n`,
      json: null,
    });
    expect(await run(init, root, "--role", "maintainer", "--role", "reviewer")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(
        "--role differs from the configured roles in coordination-kit.json: omit it",
      ),
    });
    expect(loadLayout(root).config.projects[id]).toMatchObject({ name, short: "project" });
  });

  it("scaffolds role instructions per declared role, preserves existing ones and passes check", async () => {
    const root = fixture();
    const file = (name: string) => join(root, "docs", "roles", `${name}.md`);
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(file("reviewer"), "# Reviewer\n");
    const args = ["--project", "sample", "--role", "maintainer", "--role", "reviewer"];
    expect(await run(init, root, ...args)).toMatchObject({
      code: EXIT_OK,
      json: {
        scaffold: {
          roleInstructions: [
            { action: "create", path: file("maintainer"), address: "sample/maintainer" },
            { action: "preserve", path: file("reviewer"), address: "sample/reviewer" },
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
      return run(
        (io, _root, argv) => main(io, ["--format=json", ...argv]),
        directory,
        "--workspace",
        directory,
        "check",
      );
    };
    expect(await checked(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });

    // A single-role project needs no role instructions.
    const single = fixture();
    expect(await run(init, single, "--project", "solo")).toMatchObject({
      json: { scaffold: { roleInstructions: [] } },
    });
    expect(readJson(join(single, "coordination-kit.json"))).not.toHaveProperty("instructionsRoot");
    expect(existsSync(join(single, "docs", "roles"))).toBe(false);
    expect(await checked(single)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  });

  it("validates options without echoing their values and reuses an explicit project ID", async () => {
    const root = join(fixture(true), "Invalid Project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    const noFile = expect.not.stringContaining("coordination-kit.json");
    const project = await run(init, root, "--project", "DO_NOT_PRINT");
    expect(project).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        "--project ID: project ID contains an uppercase letter; use lowercase letters, digits, dashes and underscores",
      ),
    });
    expect(project.err).not.toContain("DO_NOT_PRINT");
    expect(await run(init, root, "--project", "DO_NOT_PRINT")).toMatchObject({ err: noFile });
    const role = await run(
      init,
      root,
      "--project",
      "sample",
      "--role",
      "a",
      "--role",
      "DO_NOT_PRINT",
    );
    expect(role).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        "--role ROLE: role contains an uppercase letter; use lowercase letters, digits, dashes and underscores",
      ),
    });
    expect(role.err).not.toContain("DO_NOT_PRINT");
    const name = await run(
      init,
      root,
      "--project",
      "do-not-print",
      "--name",
      "DO_NOT_PRINT".repeat(3),
    );
    expect(name.code).toBe(EXIT_USAGE);
    expect(name.err).toContain("--name NAME: must be at most 32 characters");
    expect(name.err).not.toContain("do-not-print");
    expect(name.err).not.toContain("DO_NOT_PRINT");
    const reserved = await run(
      init,
      root,
      "--project",
      "coordination-kit",
      "--role",
      "operator",
      "--role",
      "x",
    );
    expect(reserved.code).toBe(EXIT_USAGE);
    expect(reserved.err).toContain(
      "--role ROLE: is reserved for Coordination Kit; use a different role name",
    );
    expect(reserved.err).not.toContain("operator");
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    expect(await run(init, root)).toMatchObject({
      code: EXIT_OK,
      json: { project: "sample", duplicate: true },
    });
  });

  it("derives a valid project ID and short name, and asks for an ID only when the name gives none", async () => {
    const derived = async (name: string, ...args: string[]) => {
      const root = join(fixture(true), name);
      mkdirSync(root);
      git(root, ["init", "-q", "-b", "main"]);
      writeFileSync(join(root, ".gitignore"), IGNORE);
      const { code, err } = await run(init, root, ...args);
      return code === EXIT_OK
        ? (readJson(join(root, "coordination-kit.json")) as { projects: object }).projects
        : { code, err };
    };
    expect(await derived("Dog Walks.Project")).toEqual({
      "dog-walks-project": { path: ".", short: "dog" },
    });
    expect(await derived("ada")).toEqual({ ada: { path: "." } });
    expect(await derived("___")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--project ID: the ID comes from the checkout directory's name"),
    });
    expect(await derived("___", "--project", "walks")).toEqual({ walks: { path: "." } });
  });

  it("refuses blank options as usage and other options of a new root in a workspace", async () => {
    const root = fixture();
    const config = {
      projects: {
        example: { name: "Example", path: "../example" },
        workspace: { path: ".", short: "work" },
      },
      schema: 4,
    };
    const configPath = join(root, "coordination-kit.json");
    writeFileSync(configPath, JSON.stringify(config));

    for (const args of [
      ["--project", " "],
      ["--name", "\t"],
      ["--short", ""],
      ["--role", " "],
      ["--role", "dev", "--role", "\t"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const blank = await run(init, root, ...args);
      expect(blank.code).toBe(EXIT_USAGE);
      expect(blank.err).toContain("is blank");
    }
    expect(await run(init, root, "--project", "sample")).toEqual({
      code: EXIT_REFUSED,
      err: refusalLine("init-options-unsupported"),
      json: null,
    });
    expect(Object.keys(loadLayout(root).config.projects)).toEqual(["example", "workspace"]);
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
      "--project",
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
        commit: [
          "coordination-kit.json",
          "docs/work/.gitkeep",
          ...["maintainer", "reviewer"].map((name) => `docs/roles/${name}.md`),
        ].map((path) => join(root, path)),
        project: "sample-project",
        defaultRole: "sample-project/maintainer",
        duplicate: false,
        revision: 0,
        roles,
      },
    });
    expect(readFileSync(ignore, "utf8")).toBe(`unrelated-pattern\n${IGNORE}`);
    expect(readFileSync(unrelated, "utf8")).toBe('{"unrelated":true}\n');
    expect(readFileSync(join(varDir, "fixture"), "utf8")).toBe("untouched");
    const layout = loadLayout(root);
    expect(layout).toMatchObject({
      config: {
        projects: {
          "sample-project": { defaultRole: "sample-project/maintainer", path: ".", roles },
        },
      },
      configFile: join(root, "coordination-kit.json"),
      varDir: join(root, ".coordination-kit"),
    });
    expect(existsSync(layout.registryFile)).toBe(false);
    expect(git(root, ["ls-files", "--", "coordination-kit.json"])).toBe("");
    const before = [layout.configFile, ignore].map((path) => readFileSync(path));
    expect(await run(init, root, "--project", "sample-project")).toMatchObject({
      code: EXIT_OK,
      json: { commit: [], duplicate: true, revision: 0 },
    });
    expect(await run(init, root, "--project", "different")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(
        "--project differs from the configured project ID in coordination-kit.json: omit it, " +
          "or run project rename PROJECT NEW",
      ),
    });
    expect([layout.configFile, ignore].map((path) => readFileSync(path))).toEqual(before);
  });

  it("creates the tracked folders with the default mode and the state folder private", async () => {
    const root = fixture();
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    const mode = (path: string) => statSync(join(root, path)).mode & 0o777;
    expect(mode("docs")).toBe(0o777 & ~process.umask());
    expect(mode("docs/work")).toBe(0o777 & ~process.umask());
    expect(mode(".coordination-kit")).toBe(0o700);
  });

  it("tracks a missing keep file independently of an existing work directory", async () => {
    const root = fixture();
    const folder = join(root, "docs", "work");
    const keep = join(folder, ".gitkeep");
    mkdirSync(folder, { recursive: true });
    const first = await run(init, root, "--project", "sample");
    expect(first.code).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      commit: [join(root, "coordination-kit.json"), keep],
      scaffold: { createWorkDirectory: false },
    });
    expect(readFileSync(keep, "utf8")).toBe("");
    writeFileSync(keep, "mine\n");
    expect((await run(init, root, "--project", "sample")).json).toMatchObject({
      commit: [],
      duplicate: true,
    });
    expect(readFileSync(keep, "utf8")).toBe("mine\n");
  });

  it("refuses work folder and keep entry conflicts before any write", async () => {
    const conflicting = fixture();
    mkdirSync(join(conflicting, "docs"));
    writeFileSync(join(conflicting, "docs", "work"), "conflict\n");
    const folder = await run(init, conflicting, "--project", "sample");
    expect(folder.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(folder.err).error).toBe("path-conflict");
    expect(existsSync(join(conflicting, "coordination-kit.json"))).toBe(false);
    expect(existsSync(join(conflicting, ".coordination-kit"))).toBe(false);
    expect(readFileSync(join(conflicting, "docs", "work"), "utf8")).toBe("conflict\n");

    const directory = fixture();
    const directoryKeep = join(directory, "docs", "work", ".gitkeep");
    mkdirSync(directoryKeep, { recursive: true });
    const kept = await run(init, directory, "--project", "sample");
    expect(kept.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(kept.err).error).toBe("path-conflict");
    expect(existsSync(join(directory, "coordination-kit.json"))).toBe(false);
    expect(existsSync(join(directory, ".coordination-kit"))).toBe(false);
    expect(lstatSync(directoryKeep).isDirectory()).toBe(true);

    const linked = fixture();
    const target = join(fixture(), "target");
    const linkedKeep = join(linked, "docs", "work", ".gitkeep");
    writeFileSync(target, "target\n");
    mkdirSync(join(linked, "docs", "work"), { recursive: true });
    symlinkSync(target, linkedKeep);
    const symlink = await run(init, linked, "--project", "sample");
    expect(symlink.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(symlink.err).error).toBe("path-conflict");
    expect(existsSync(join(linked, "coordination-kit.json"))).toBe(false);
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    expect(lstatSync(linkedKeep).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("target\n");
  });

  it("refuses a registry whose configuration is gone, and writes no new configuration", async () => {
    const root = fixture();
    const registry = join(root, ".coordination-kit", "registry.json");
    mkdirSync(join(root, ".coordination-kit"));
    writeFileSync(registry, "{}\n");
    const refused = await run(init, root, "--project", "sample");
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(refused.err).error).toBe("registry-without-config");
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(readFileSync(registry, "utf8")).toBe("{}\n");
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

  it("rejects invalid input and existing managed or symlinked state before overwriting", async () => {
    const root = fixture();
    for (const args of [
      ["--provider", "github"],
      ["--repository", "owner/repo"],
      ["--role", "only"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(init, root, "--project", "sample", ...args), args[0]).toMatchObject({
        code: EXIT_USAGE,
      });
    }
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    // Outside a Git checkout, Git itself fails.
    expect(await run(init, fixture(true), "--project", "sample")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("coordination-kit: git-failed: "),
    });
    const target = fixture();
    symlinkSync(target, join(root, ".coordination-kit"), "dir");
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(target, "registry.json"))).toBe(false);
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
  });

  it("accepts an existing matching configuration and refuses independently tracked runtime paths", async () => {
    const root = fixture();
    const configPath = join(root, "coordination-kit.json");
    const config = '{"schema":4,"projects":{"sample":{"path":"."}}}';
    writeFileSync(configPath, config);
    expect(await run(init, root, "--project", "other")).toMatchObject({ code: EXIT_REFUSED });
    expect(existsSync(join(root, ".coordination-kit"))).toBe(false);
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { commit: [join(root, "docs/work/.gitkeep")], duplicate: true, revision: 0 },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);

    const tracked = fixture();
    rmSync(join(tracked, ".gitignore"));
    mkdirSync(join(tracked, ".coordination-kit"));
    writeFileSync(join(tracked, ".coordination-kit", "fixture"), "tracked");
    git(tracked, ["add", "--", ".coordination-kit/fixture"]);
    expect(await run(init, tracked, "--project", "sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("state-dir-tracked"),
    });
  });
});

describe("single-project session join", () => {
  it("joins the sole role from a session, then resumes it", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample");
    const join_ = joiner(root, { CODEX_THREAD_ID: MAINTAINER });
    expect(await join_("sample")).toMatchObject({
      code: EXIT_OK,
      json: {
        address: "sample",
        joined: true,
        next: null,
        session: { conversation: MAINTAINER, harness: "codex", lead: true, name: "sample" },
      },
    });
    expect(existsSync(join(root, ".agents"))).toBe(false);
    expect(readRegistry(loadLayout(root)).sessions).toMatchObject([
      { conversation: MAINTAINER, address: "sample", harness: "codex", name: "sample" },
    ]);
    expect(await join_()).toMatchObject({ code: EXIT_OK, json: { joined: false } });
  });

  it("refuses a plain shell and an ambiguous session without changing the registry", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample");
    const both = { CLAUDE_CODE_SESSION_ID: REVIEWER, CODEX_THREAD_ID: MAINTAINER };
    expect(await joiner(root, {})("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("session-required"),
    });
    expect(await joiner(root, both)("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("caller-ambiguous"),
    });
    expect(await joiner(root, { CODEX_THREAD_ID: "malformed" })("sample")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"conversation-id-invalid"}\n',
    });
    expect(readRegistry(loadLayout(root)).revision).toBe(0);
  });

  it("addresses each role of a project with several and keeps a session in one role", async () => {
    const root = fixture();
    await run(init, root, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
    const maintainer = joiner(root, { CODEX_THREAD_ID: MAINTAINER });
    expect(await maintainer()).toMatchObject({ err: CALLER_UNBOUND });
    // PROJECT alone joins the project's default role, the first listed.
    expect(await maintainer("sample")).toMatchObject({
      code: EXIT_OK,
      json: { address: "sample/maintainer", joined: true, session: { name: "sample-maintainer" } },
    });
    expect(await maintainer("sample/reviewer")).toMatchObject({
      err: '{"error":"session-in-role","reason":"sample/maintainer"}\n',
    });
    expect(
      await joiner(root, { CLAUDE_CODE_SESSION_ID: REVIEWER })("sample/reviewer"),
    ).toMatchObject({
      code: EXIT_OK,
      json: { session: { harness: "claude", name: "sample-reviewer" } },
    });
    expect(
      await joiner(root, { CLAUDE_CODE_SESSION_ID: OTHER })("sample/maintainer"),
    ).toMatchObject({
      code: EXIT_OK,
      json: { joined: true, session: { lead: false, name: "sample-maintainer-claude" } },
    });
    expect(readRegistry(loadLayout(root))).toMatchObject({
      revision: 3,
      sessions: [
        { conversation: MAINTAINER, address: "sample/maintainer" },
        { conversation: REVIEWER, address: "sample/reviewer" },
        { conversation: OTHER, address: "sample/maintainer" },
      ],
    });
  });

  it("takes a folder of a linked worktree as the same folder of the primary checkout", async () => {
    const root = fixture();
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    git(root, [...identity, "commit", "--allow-empty", "-qm", "Initial"]);
    expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
    const linked = join(root, ".worktrees", "sample-0001");
    git(root, ["worktree", "add", "-q", "--detach", linked, "HEAD"]);
    const session = { CODEX_THREAD_ID: MAINTAINER };
    const fromEnv = (env: NodeJS.ProcessEnv, cwd: string, ...argv: string[]) =>
      run((io) => main({ ...io, cwd, env }, argv), root);
    const from = (cwd: string, ...argv: string[]) => fromEnv(session, cwd, ...argv);
    expect(await from(linked, "--format=json", "session", "join", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { address: "sample", joined: true },
    });
    expect(await from(root, "--workspace", linked, "--format=json", "status")).toMatchObject({
      json: { workspace: realpathSync(root) },
    });
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    // A folder below the top of a linked worktree means the same folder of the primary checkout, which is in
    // the workspace, but is none when it is named.
    mkdirSync(join(root, "below"));
    const below = join(linked, "below");
    mkdirSync(below);
    for (const [env, cwd, argv] of [
      [session, root, ["--workspace", below]],
      [{ ...session, COORDINATION_KIT_WORKSPACE: below }, root, []],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const err = (await fromEnv(env, cwd, ...argv, "status")).err;
      expect(err).toContain(
        "coordination-kit.json does not exist; run init, or name the root with --workspace",
      );
      expect(err).not.toContain(join(realpathSync(root), "below", "coordination-kit.json"));
    }
    expect(await from(below, "--format=json", "status")).toMatchObject({
      json: { workspace: realpathSync(root) },
    });
    // init alone refuses a linked worktree, and a folder below the top of a checkout.
    for (const argv of [
      ["init"],
      ["--workspace", linked, "init"],
      ["--workspace", join(root, "below"), "init"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await from(argv.length === 1 ? linked : root, "--format=json", ...argv)).toMatchObject(
        {
          code: EXIT_REFUSED,
          err: '{"error":"checkout-not-primary","reason":"run init at the top of the primary checkout"}\n',
        },
      );
    }
  });
});

it("refuses a linked worktree whose primary checkout moved, instead of reading it as a root", async () => {
  const root = fixture();
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  expect(await run(init, root, "--project", "sample")).toMatchObject({ code: EXIT_OK });
  git(root, ["add", "-A"]);
  git(root, [...identity, "commit", "-qm", "Initial"]);
  const linked = `${root}-linked`;
  git(root, ["worktree", "add", "-q", "--detach", linked, "HEAD"]);
  renameSync(root, `${root}-moved`);
  const env = { CODEX_THREAD_ID: MAINTAINER };
  for (const argv of [["status"], ["session", "join", "sample"]]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await run((io) => main({ ...io, cwd: linked, env }, argv), linked)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringMatching(/^coordination-kit: git-failed: fatal: not a git repository/u),
      json: null,
    });
  }
  expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
});

describe("workspace init", () => {
  /**
   * A workspace root with a project at `.` and one inside it, an outside checkout of two projects,
   * another one and a project whose checkout is missing; the kit installed at the root.
   */
  function workspace() {
    const base = realpathSync(fixture(true));
    const root = join(base, "games");
    const checkout = (path: string) => {
      mkdirSync(path, { recursive: true });
      git(path, ["init", "-q", "-b", "main"]);
      return path;
    };
    checkout(root);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    mkdirSync(join(root, "tools"));
    mkdirSync(join(checkout(join(base, "ada")), "docs"));
    checkout(join(base, "archie"));
    const config = JSON.stringify({
      projects: {
        games: { roles: ["lead", "tech"], defaultRole: "lead", path: "." },
        tools: { path: "tools" },
        ada: { roles: ["art", "tech"], defaultRole: "tech", path: "../ada" },
        "ada-docs": { path: "../ada/docs" },
        archie: { path: "../archie" },
        gone: { path: "../gone" },
      },
      schema: 4,
    });
    writeFileSync(join(root, "coordination-kit.json"), config);
    const modules = join(root, "node_modules", "@andornaut");
    mkdirSync(join(modules, "coordination-kit", "dist"), { recursive: true });
    writeFileSync(
      join(modules, "coordination-kit", "package.json"),
      JSON.stringify({ bin: { "coordination-kit": "dist/cli.js" } }),
    );
    const entry = join(modules, "coordination-kit", "dist", "cli.js");
    const initAt = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await init(
        {
          cwd: root,
          entry,
          env: {},
          format: "json",
          err: (line) => (err += line),
          out: (line) => (out += line),
        },
        root,
        args,
      );
      return { code, err, json: out === "" ? null : (JSON.parse(out) as unknown) };
    };
    return { base, config, entry, initAt, root };
  }

  const read = (path: string) => readFileSync(path, "utf8");

  it("prepares each checkout, keeps the configuration and repeats unchanged", async () => {
    const { base, config, entry, initAt, root } = workspace();
    const [ada, archie] = [join(base, "ada"), join(base, "archie")];
    const exclude = (path: string) => join(path, ".git", "info", "exclude");
    const first = await initAt();
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      checkouts: [
        { folder: root, localExclude: exclude(root), projects: ["games", "tools"] },
        {
          folder: ada,
          localExclude: exclude(ada),
          projects: ["ada", "ada-docs"],
        },
        {
          folder: archie,
          localExclude: exclude(archie),
          projects: ["archie"],
        },
      ],
      duplicate: true,
      join: `node ${entry} --workspace ${root} session join PROJECT`,
      projects: ["games", "tools", "ada", "ada-docs", "archie", "gone"],
      unavailable: [{ project: "gone", reason: "project-path-missing" }],
    });
    expect(read(join(root, "coordination-kit.json"))).toBe(config);
    expect(existsSync(join(root, "docs"))).toBe(false);
    const folders = [root, ada, archie];
    for (const path of folders) {
      mkdirSync(join(path, ".worktrees"));
      writeFileSync(join(path, ".worktrees", "file"), "");
      expect(git(path, ["status", "--porcelain"])).not.toMatch(/\.worktrees|\.coordination-kit/u);
      expect(existsSync(join(path, "AGENTS.md"))).toBe(false);
    }

    const excludes = folders.map((path) => read(exclude(path)));
    expect((await initAt()).json).toMatchObject({
      checkouts: folders.map(() => ({ localExclude: null })),
    });
    expect(folders.map((path) => read(exclude(path)))).toEqual(excludes);

    // The options of a new single-project root do not apply.
    expect(await initAt("--project", "games")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("init-options-unsupported"),
    });
  });
});
