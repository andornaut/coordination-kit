import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import type { SessionSettings } from "../types.ts";
import {
  claudeLaunchProblems,
  hasGitSegment,
  launchSettings,
  moveProblem,
  writeLaunchSettings,
} from "./launch.ts";

function checkout(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claude-launch-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const home = join(dir, "home");
  const repository = join(dir, "my_project.x");
  const cwd = join(repository, "nested");
  for (const path of [join(home, ".claude"), join(repository, ".git"), join(cwd, ".claude")]) {
    mkdirSync(path, { recursive: true });
  }
  const write = (path: string, value: unknown) =>
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return {
    dir,
    cwd,
    env: { HOME: home },
    memory: join(home, ".claude/projects", repository.replaceAll(/[/._]/g, "-"), "memory"),
    user: (value: unknown) => write(join(home, ".claude/settings.json"), value),
    project: (value: unknown) => write(join(cwd, ".claude/settings.json"), value),
    local: (value: unknown) => write(join(cwd, ".claude/settings.local.json"), value),
  };
}

const command = (text: string) => ({ type: "command", command: text });
const sessionStart = (...groups: unknown[]) => ({ hooks: { SessionStart: groups } });
const passed = (settings: Record<string, unknown>) =>
  (settings.hooks as { SessionStart: { matcher: string; hooks: any[] }[] } | undefined)
    ?.SessionStart ?? [];

test("auto memory is the working directory's choice, else the user's, else the repository's own", (t) => {
  const { cwd, dir, env, local, memory, project, user } = checkout(t);
  assert.deepEqual(launchSettings(cwd, env), { autoMemoryDirectory: memory });
  const configured = { ...env, CLAUDE_CONFIG_DIR: join(dir, "config") };
  assert.equal(
    launchSettings(cwd, configured).autoMemoryDirectory,
    memory.replace(join(dir, "home/.claude"), join(dir, "config")),
  );
  // A named project directory is the same for every launch directory.
  const named = { ...configured, CLAUDE_CODE_PROJECT_DIR_NAME: "x" };
  assert.deepEqual(launchSettings(cwd, named), {});
  // Claude applies the user's choice in every launch directory, but /cd skips the working
  // directory's.
  user({ autoMemoryDirectory: "/user" });
  assert.deepEqual(launchSettings(cwd, env), {});
  project({ autoMemoryDirectory: "~/project" });
  assert.deepEqual(launchSettings(cwd, env), { autoMemoryDirectory: "~/project" });
  local({ autoMemoryDirectory: "/local" });
  assert.deepEqual(launchSettings(cwd, env), { autoMemoryDirectory: "/local" });
  assert.deepEqual(launchSettings(cwd, named), { autoMemoryDirectory: "/local" });
});

test("SessionStart hooks pass only for the launch sources that their matcher selects", (t) => {
  const { cwd, env, local, project } = checkout(t);
  const matched = (matcher?: string) => {
    project(sessionStart({ ...(matcher === undefined ? {} : { matcher }), hooks: [command("x")] }));
    return passed(launchSettings(cwd, env)).map((group) => group.matcher);
  };
  for (const [matcher, expected] of [
    [undefined, ["startup|resume"]],
    ["", ["startup|resume"]],
    ["*", ["startup|resume"]],
    ["startup", ["startup"]],
    ["compact, resume", ["resume"]],
    ["start", []],
    ["compact|clear", []],
    ["^(startup|compact)$", ["startup"]],
    ["s.*", ["startup|resume"]],
  ] as [string | undefined, string[]][]) {
    assert.deepEqual(matched(matcher), expected, String(matcher));
  }
  // Both files of the working directory contribute, and types that Claude skips at launch are left
  // out.
  project(sessionStart({ hooks: [command("a"), { type: "mcp_tool", server: "s", tool: "t" }] }));
  local(sessionStart({ hooks: [command("b")] }));
  assert.deepEqual(
    passed(launchSettings(cwd, env)).map(({ hooks }) => hooks.length),
    [1, 1],
  );
  local({ disableAllHooks: true });
  assert.deepEqual(passed(launchSettings(cwd, env)), []);
});

test("a passed hook runs in the working directory with it as its project directory", (t) => {
  const { cwd, dir, env, project } = checkout(t);
  const script = `printf '%s\\n' "$PWD" "$CLAUDE_PROJECT_DIR" "\${CLAUDE_PROJECT_DIR}" # end`;
  project(
    sessionStart({
      hooks: [
        { ...command(script), timeout: 5 },
        { ...command("sh"), args: ["-c", script] },
      ],
    }),
  );
  const [group] = passed(launchSettings(cwd, env));
  const [shell, exec] = group!.hooks;
  assert.equal(shell.timeout, 5);
  const options = {
    cwd: dir,
    env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: dir },
    encoding: "utf8",
  } as const;
  const expected = `${cwd}\n${cwd}\n${cwd}\n`;
  assert.equal(execFileSync("sh", ["-c", shell.command], options), expected);
  assert.equal(execFileSync(exec.command, exec.args, options), expected);
});

test("invalid Claude settings are reported by file without their contents", (t) => {
  const { cwd, env, local, project, user } = checkout(t);
  const secret = "SECRET";
  for (const write of [user, project, local]) {
    write(`{"${secret}": ${secret}`);
    const found = moveProblem("project", cwd, env);
    assert.equal(found?.code, "claude-settings-invalid");
    assert.match(found.message, /^\/.*settings(?:\.local)?\.json: /);
    assert.doesNotMatch(found.message, /SECRET/);
    write({});
  }
  for (const value of [
    { autoMemoryDirectory: secret },
    { autoMemoryDirectory: `~${secret}/x` },
    { autoMemoryDirectory: [`/${secret}`] },
    { autoMemoryDirectory: null },
    { hooks: [secret] },
    { hooks: { SessionStart: secret } },
    sessionStart({ matcher: `(${secret}`, hooks: [command("x")] }),
    sessionStart({ hooks: [{ type: "command", command: "x", shell: "powershell" }] }),
    sessionStart({ hooks: [{ type: "command", [secret]: secret }] }),
  ]) {
    project(value);
    const found = moveProblem("project", cwd, env);
    assert.equal(found?.code, "claude-settings-invalid", JSON.stringify(value));
    assert.doesNotMatch(found.message, /SECRET/);
  }
  project({});
  assert.equal(moveProblem("project", cwd, env), null);
  rmSync(join(cwd, ".claude/settings.json"));
  mkdirSync(join(cwd, ".claude/settings.json"));
  assert.match(String(moveProblem("project", cwd, env)?.message), /unreadable.*EISDIR/);
});

test("a working directory that /cd could misread is refused", (t) => {
  const { env } = checkout(t);
  for (const path of [
    "/a b",
    "/a'b",
    '/a"b',
    "/a\nb",
    "/$HOME",
    "/~x",
    "/@x",
    "/a\\b",
    "/é",
    "a",
  ]) {
    assert.equal(moveProblem("project", path, env)?.code, "working-directory-unsupported", path);
  }
  assert.equal(moveProblem("project", "/srv/my_project-2.x+y", env), null);
});

test("only the first Claude session of an address reports a move problem", (t) => {
  const { cwd, dir, env, project } = checkout(t);
  project("{");
  const settings: SessionSettings = {
    tmuxSessionSuffix: null,
    mode: "auto",
    sources: { mode: null, remoteControl: null },
    claude: { remoteControl: false },
    codex: {},
    grok: {},
    pi: {},
    "pi-roam": { server: "default" },
    vibe: {},
  };
  const entry = (directory: string) => ({
    address: "project",
    claudeLaunchCwd: dir,
    cwd: directory,
    harness: "claude" as const,
  });
  const problems = claudeLaunchProblems(settings, dir, [entry("/first dir"), entry(cwd)], env);
  assert.deepEqual(
    problems.map(({ code, subject }) => ({ code, subject })),
    [{ code: "working-directory-unsupported", subject: "project" }],
  );
});

const CLEARED = "kit cleared";

test("the /clear hook gives the kit its input, and prints only the instructions, also when that fails", async (t) => {
  const { cwd, dir, env } = checkout(t);
  const layout = { stateDir: join(dir, "state") };
  const session = { harness: "claude" as const, conversation: "conversation", cwd };
  const instructions = join(dir, "instructions.md");
  writeFileSync(instructions, "Instructions.\n");
  const taken = join(dir, "taken");
  const shown = (cleared: string) => {
    const { settingsFile } = writeLaunchSettings(layout, session, instructions, cleared, env);
    const [group] = passed(JSON.parse(readFileSync(String(settingsFile), "utf8")));
    const { command: hook } = (group!.hooks as { command: string }[])[0]!;
    return execFileSync("sh", ["-c", hook], { encoding: "utf8", input: "from Claude" });
  };
  assert.equal(shown("sh -c 'echo noise; echo noise >&2; exit 9'"), "Instructions.\n");
  assert.equal(shown(`tee ${taken}`), "Instructions.\n");
  // It runs in the background, for longer than the default second on a busy machine.
  await vi.waitFor(() => assert.equal(readFileSync(taken, "utf8"), "from Claude"), 4000);
});

test("the launch settings file is private, replaced on change and never a followed link", (t) => {
  const { cwd, dir, env, project } = checkout(t);
  const layout = { stateDir: join(dir, "state") };
  const session = { harness: "claude" as const, conversation: "conversation", cwd, launchCwd: dir };
  const { settingsFile } = writeLaunchSettings(layout, session, "/state/it's.md", CLEARED, env);
  assert.equal(settingsFile, join(dir, "state/session-frontends/conversation.settings.json"));
  assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
  project(sessionStart({ hooks: [command("x")] }));
  writeLaunchSettings(layout, session, "/state/it's.md", CLEARED, env);
  const [own, shown, reopened, ...rest] = passed(JSON.parse(readFileSync(settingsFile, "utf8")));
  assert.equal(own!.matcher, "startup|resume");
  assert.deepEqual(shown, {
    matcher: "clear",
    hooks: [
      {
        type: "command",
        command: String.raw`{ ${CLEARED} <&3 >/dev/null 2>&1 & } 3<&0; cat '/state/it'\''s.md'`,
      },
    ],
  });
  assert.deepEqual(reopened, {
    matcher: "resume",
    hooks: [{ type: "command", command: `{ ${CLEARED} <&3 >/dev/null 2>&1 & } 3<&0` }],
  });
  assert.deepEqual(rest, []);
  const atStartup = () =>
    JSON.parse(readFileSync(settingsFile, "utf8")).remoteControlAtStartup as unknown;
  assert.equal(atStartup(), false);
  writeLaunchSettings(layout, { ...session, remoteControl: true }, "/state/it's.md", CLEARED, env);
  assert.equal(atStartup(), undefined);
  rmSync(settingsFile);
  const other = join(dir, "other");
  writeFileSync(other, "kept");
  symlinkSync(other, settingsFile);
  assert.throws(
    () => writeLaunchSettings(layout, session, "/state/it's.md", CLEARED, env),
    /not an owned file/,
  );
  assert.equal(readFileSync(other, "utf8"), "kept");
});

test("only a whole .git path segment of an origin URL counts", () => {
  for (const url of [
    "/srv/project/.git",
    "host:project/.git",
    "ssh://host/.git/project",
    "file:///a/.git/",
  ]) {
    assert.equal(hasGitSegment(url), true, url);
  }
  for (const url of [
    "git@host:owner/project.git",
    "https://host/owner/project.git",
    "/srv/.github/project",
  ]) {
    assert.equal(hasGitSegment(url), false, url);
  }
});
