import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { format } from "prettier";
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
  const root = mkdtempSync(join(tmpdir(), "single-project-"));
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
      "--root",
      root,
      "session",
      "join",
      ...args,
    );
}

describe("single-project init", () => {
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
    expect(first).toContain("lists the commands.");
    expect(existsSync(join(root, "docs", "work"))).toBe(true);
    expect(git(root, ["check-ignore", "--", "AGENTS.md"])).toContain("AGENTS.md");
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "preserve" } } },
    });
    expect(readFileSync(path, "utf8")).toBe(first);
    writeFileSync(
      path,
      `${first.replace("`help TOPIC` lists", "Stale managed instructions.")}After.\r\n`,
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

  it("names session join in local instructions and preserves a tracked file", async () => {
    const root = fixture();
    expect(await run(init, root, "--project", "sample")).toMatchObject({
      code: EXIT_OK,
      json: { scaffold: { instructions: { action: "create" } } },
    });
    const instructions = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(instructions).toContain("run `session join sample` once");
    const several = fixture();
    await run(init, several, "--project", "sample", "--role", "maintainer", "--role", "reviewer");
    expect(readFileSync(join(several, "AGENTS.md"), "utf8")).toContain(
      "run `session join ADDRESS` with your role (sample/maintainer, sample/reviewer) once.",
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

  it("infers the project ID and points the next steps at check and session start", async () => {
    const root = join(fixture(true), "sample-project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    const project = basename(root);
    expect(await run(init, root, "--short", "Sample")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        '--short SHORT: short name "Sample" contains an uppercase letter; pass a short name of',
      ),
    });
    expect(existsSync(join(root, "coordination-kit.json"))).toBe(false);
    expect(await run(init, root, "--short", "sample")).toMatchObject({
      code: EXIT_OK,
      json: {
        project,
        roles: [project],
        scaffold: {
          next: [
            `coordination-kit --root ${root} check`,
            `coordination-kit --root ${root} session start --harness HARNESS`,
          ],
        },
      },
    });
    // An installed package with another kit beside it, which the section does not name; a path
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
      `${ck} --root ${root} check`,
      `${ck} --root ${root} session start --harness HARNESS`,
    ]);
    // Agent shells lose shell functions between commands, so the section names exact prefixes.
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(
      [
        "<!-- BEGIN coordination-kit: standalone -->",
        "",
        `## Coordination Kit for ${project}`,
        "",
        `Run \`${ck} --root ${root} COMMAND\` with this exact prefix, also from linked worktrees. ` +
          "`help` lists the commands.",
        "",
        `- In each new session, run \`session join ${project}\` once. It prints the rules for working ` +
          "here. A session that",
        "  restarts, resumes or compacts its context stays joined.",
        "- If you are already joined, or your context was compacted, read the rules with",
        "  `session join --instructions`.",
        "- Never commit, stash, revert or tidy uncommitted changes you did not make.",
        "",
        "<!-- END coordination-kit: standalone -->",
        "",
      ].join("\n"),
    );
    // An old section is replaced by the next init.
    const current = readFileSync(join(root, "AGENTS.md"), "utf8");
    const stale = current.replace(/^Run [\s\S]*?(?=\n<!-- END)/mu, "Old section.\n");
    expect(stale).not.toBe(current);
    writeFileSync(join(root, "AGENTS.md"), stale);
    await init({ cwd: root, entry, env: {}, err: () => {}, out: () => {} }, root, []);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(current);
    // The section is Markdown as the repository's formatter writes it.
    const section = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(await format(section, { parser: "markdown", printWidth: 100 })).toBe(section);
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
      err: expect.stringContaining("--short SHORT: must be at most 8 characters; pass a short"),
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
          `--name differs from the name of ${id} in coordination-kit.json: omit it; ` +
          `--short differs from the short name of ${id} in coordination-kit.json: omit it`,
      })}\n`,
      json: null,
    });
    expect(await run(init, root, "--role", "maintainer", "--role", "reviewer")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(
        `--role differs from the roles of ${id} in coordination-kit.json: omit it`,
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
        "--root",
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

  it("validates the options and reuses an existing explicit project ID", async () => {
    const root = join(fixture(true), "Invalid Project");
    mkdirSync(root);
    git(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, ".gitignore"), IGNORE);
    const noFile = expect.not.stringContaining("coordination-kit.json");
    expect(await run(init, root, "--project", "Sample")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        '--project ID: project ID "Sample" contains an uppercase letter; use',
      ),
    });
    expect(await run(init, root, "--project", "Sample")).toMatchObject({ err: noFile });
    expect(
      await run(init, root, "--project", "sample", "--role", "a", "--role", "B"),
    ).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining('--role ROLE: role "B" contains an uppercase letter; a role'),
    });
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

  it("refuses the options of a new root in a workspace of several projects", async () => {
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
        "--project differs from project sample-project of coordination-kit.json: omit it, or run project " +
          "rename sample-project NEW",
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
    expect(await from(root, "--root", linked, "--format=json", "status")).toMatchObject({
      json: { root: realpathSync(root) },
    });
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    // A folder below the top of a linked worktree means the same folder of the primary checkout,
    // whichever way the root is given.
    mkdirSync(join(root, "below"));
    const below = join(linked, "below");
    mkdirSync(below);
    for (const [env, cwd, argv] of [
      [session, below, []],
      [session, root, ["--root", below]],
      [{ ...session, COORDINATION_KIT_ROOT: below }, root, []],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect((await fromEnv(env, cwd, ...argv, "status")).err).toContain(
        `${join(realpathSync(root), "below", "coordination-kit.json")} does not exist; `,
      );
    }
    // init alone refuses a linked worktree, and a folder below the top of a checkout.
    for (const argv of [
      ["init"],
      ["--root", linked, "init"],
      ["--root", join(root, "below"), "init"],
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
   * one with a tracked AGENTS.md and a project whose checkout is missing; the kits installed at the
   * root.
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
    writeFileSync(join(base, "archie", "AGENTS.md"), "# Archie\n");
    git(join(base, "archie"), ["add", "AGENTS.md"]);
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
    for (const [name, description] of [
      ["coordination-kit", "Roles and messages."],
      ["delivery-kit", "Scheduled delivery."],
    ] as const) {
      mkdirSync(join(modules, name, "dist"), { recursive: true });
      writeFileSync(
        join(modules, name, "package.json"),
        JSON.stringify({ bin: { [name]: "dist/cli.js" }, description }),
      );
    }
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
    return { base, config, entry, initAt, modules, root };
  }

  const read = (path: string) => readFileSync(path, "utf8");

  it("writes one section per checkout, keeps the configuration and repeats unchanged", async () => {
    const { base, config, initAt, modules, root } = workspace();
    const ck = `node ${join(modules, "coordination-kit", "dist/cli.js")}`;
    const exclude = (path: string) => join(path, ".git", "info", "exclude");
    const first = await initAt();
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      projects: ["games", "tools", "ada", "ada-docs", "archie", "gone"],
      duplicate: true,
      instructions: [
        {
          action: "create",
          projects: ["games", "tools"],
          localExclude: exclude(root),
          path: join(root, "AGENTS.md"),
        },
        {
          action: "create",
          projects: ["ada", "ada-docs"],
          localExclude: exclude(join(base, "ada")),
          path: join(base, "ada", "AGENTS.md"),
        },
        {
          action: "preserve-tracked",
          projects: ["archie"],
          localExclude: exclude(join(base, "archie")),
          path: join(base, "archie", "AGENTS.md"),
        },
      ],
      unavailable: [{ project: "gone", reason: "project-path-missing" }],
    });
    expect(read(join(root, "coordination-kit.json"))).toBe(config);
    expect(existsSync(join(root, "docs"))).toBe(false);
    const ada = read(join(base, "ada", "AGENTS.md"));
    // Only Coordination Kit is named, whatever else the root has installed.
    expect(ada.split("\n").slice(0, 7)).toEqual([
      "<!-- BEGIN coordination-kit: standalone -->",
      "",
      "## Coordination Kit for ada, ada-docs",
      "",
      `Run \`${ck} --root ${root} COMMAND\` with this exact prefix, also from linked worktrees. ` +
        "`help` lists the commands.",
      "",
      "- In each new session, run `session join ADDRESS` with your role (ada/art, ada/tech, ada-docs) once. " +
        "It prints the rules for working here. A session that",
    ]);
    const games = read(join(root, "AGENTS.md"));
    expect(games).toContain("## Coordination Kit for games, tools\n");
    expect(games).not.toContain("Delivery Kit:");
    expect(games).toContain("your role (games/lead, games/tech, tools) once.");
    expect(read(join(base, "archie", "AGENTS.md"))).toBe("# Archie\n");
    // A tracked AGENTS.md stays out of the exclude file; the worker worktrees never show.
    expect(read(exclude(join(base, "archie")))).not.toContain("AGENTS.md");
    for (const path of [root, join(base, "ada"), join(base, "archie")]) {
      mkdirSync(join(path, ".worktrees"));
      writeFileSync(join(path, ".worktrees", "file"), "");
      expect(git(path, ["status", "--porcelain"])).not.toContain(".worktrees");
    }
    for (const path of [root, join(base, "ada")]) {
      expect(git(path, ["check-ignore", "--", "AGENTS.md"])).toContain("AGENTS.md");
    }

    const excludes = [root, join(base, "ada")].map((path) => read(exclude(path)));
    const again = await initAt();
    expect(again.json).toMatchObject({
      instructions: [
        { action: "preserve", localExclude: null },
        { action: "preserve", localExclude: null },
        { action: "preserve-tracked", localExclude: null },
      ],
    });
    expect(read(join(root, "AGENTS.md"))).toBe(games);
    expect(read(join(base, "ada", "AGENTS.md"))).toBe(ada);
    expect([root, join(base, "ada")].map((path) => read(exclude(path)))).toEqual(excludes);

    // The options of a new single-project root do not apply.
    expect(await initAt("--project", "games")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("init-options-unsupported"),
    });
  });
});
