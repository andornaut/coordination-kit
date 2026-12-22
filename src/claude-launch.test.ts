import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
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
import { setTimeout as delay } from "node:timers/promises";

import { test, type TestContext } from "vitest";

import {
  checkoutProblem,
  checkoutSettings,
  hasGitSegment,
  writeLaunchSettings,
} from "./claude-launch.ts";
import { MOVE_TIMEOUT_MS } from "./start.ts";

function checkout(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claude-launch-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const home = join(dir, "home");
  const repository = join(dir, "my_app.x");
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

test("auto memory is the checkout's choice, else the user's, else the repository's own", (t) => {
  const { cwd, dir, env, local, memory, project, user } = checkout(t);
  assert.deepEqual(checkoutSettings(cwd, env), { autoMemoryDirectory: memory });
  const configured = { ...env, CLAUDE_CONFIG_DIR: join(dir, "config") };
  assert.equal(
    checkoutSettings(cwd, configured).autoMemoryDirectory,
    memory.replace(join(dir, "home/.claude"), join(dir, "config")),
  );
  // A named project directory is the same for every launch directory.
  const named = { ...configured, CLAUDE_CODE_PROJECT_DIR_NAME: "x" };
  assert.deepEqual(checkoutSettings(cwd, named), {});
  // Claude applies the user's choice in every launch directory, but /cd skips the checkout's.
  user({ autoMemoryDirectory: "/user" });
  assert.deepEqual(checkoutSettings(cwd, env), {});
  project({ autoMemoryDirectory: "~/project" });
  assert.deepEqual(checkoutSettings(cwd, env), { autoMemoryDirectory: "~/project" });
  local({ autoMemoryDirectory: "/local" });
  assert.deepEqual(checkoutSettings(cwd, env), { autoMemoryDirectory: "/local" });
  assert.deepEqual(checkoutSettings(cwd, named), { autoMemoryDirectory: "/local" });
});

test("SessionStart hooks pass only for the launch sources that their matcher selects", (t) => {
  const { cwd, env, local, project } = checkout(t);
  const matched = (matcher?: string) => {
    project(sessionStart({ ...(matcher === undefined ? {} : { matcher }), hooks: [command("x")] }));
    return passed(checkoutSettings(cwd, env)).map((group) => group.matcher);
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
  // Both checkout files contribute, and types that Claude skips at launch are left out.
  project(sessionStart({ hooks: [command("a"), { type: "mcp_tool", server: "s", tool: "t" }] }));
  local(sessionStart({ hooks: [command("b")] }));
  assert.deepEqual(
    passed(checkoutSettings(cwd, env)).map(({ hooks }) => hooks.length),
    [1, 1],
  );
  local({ disableAllHooks: true });
  assert.deepEqual(passed(checkoutSettings(cwd, env)), []);
});

test("a passed hook runs in the checkout with the checkout as its project directory", (t) => {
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
  const [group] = passed(checkoutSettings(cwd, env));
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

test("invalid checkout settings are reported by file without their contents", (t) => {
  const { cwd, env, local, project, user } = checkout(t);
  const secret = "SECRET";
  for (const write of [user, project, local]) {
    write(`{"${secret}": ${secret}`);
    const found = checkoutProblem("app", cwd, env);
    assert.equal(found?.code, "checkout-settings-invalid");
    assert.match(found.message, /^app: \/.*settings(?:\.local)?\.json: /);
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
    const found = checkoutProblem("app", cwd, env);
    assert.equal(found?.code, "checkout-settings-invalid", JSON.stringify(value));
    assert.doesNotMatch(found.message, /SECRET/);
  }
  project({});
  assert.equal(checkoutProblem("app", cwd, env), null);
  rmSync(join(cwd, ".claude/settings.json"));
  mkdirSync(join(cwd, ".claude/settings.json"));
  assert.match(String(checkoutProblem("app", cwd, env)?.message), /unreadable.*EISDIR/);
});

test("a checkout path that /cd could misread is refused", (t) => {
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
    assert.equal(checkoutProblem("app", path, env)?.code, "checkout-path-unsupported", path);
  }
  assert.equal(checkoutProblem("app", "/srv/my_app-2.x+y", env), null);
});

test("the launch settings file is private, replaced on change and never a followed link", (t) => {
  const { cwd, dir, env, project } = checkout(t);
  const layout = { stateDir: join(dir, "state") };
  const session = { harness: "claude" as const, id: "conversation", cwd, launchCwd: dir };
  const { settingsFile } = writeLaunchSettings(layout, session, env);
  assert.equal(settingsFile, join(dir, "state/session-frontends/conversation.settings.json"));
  assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
  project(sessionStart({ hooks: [command("x")] }));
  writeLaunchSettings(layout, session, env);
  assert.equal(passed(JSON.parse(readFileSync(settingsFile, "utf8"))).length, 1);
  rmSync(settingsFile);
  const other = join(dir, "other");
  writeFileSync(other, "kept");
  symlinkSync(other, settingsFile);
  assert.throws(() => writeLaunchSettings(layout, session, env), /not an owned file/);
  assert.equal(readFileSync(other, "utf8"), "kept");
});

test("only a whole .git path segment of an origin URL counts", () => {
  for (const url of ["/srv/app/.git", "host:app/.git", "ssh://host/.git/app", "file:///a/.git/"]) {
    assert.equal(hasGitSegment(url), true, url);
  }
  for (const url of ["git@host:owner/app.git", "https://host/owner/app.git", "/srv/.github/app"]) {
    assert.equal(hasGitSegment(url), false, url);
  }
});

// Stands in for Claude: runs a hook as `sh -c`, then runs BODY and prints the hook's outcome.
const host = (body: string) => `
  const child = require("node:child_process").spawn("sh", ["-c", process.argv[1]]);
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data));
  child.on("close", (code) => {
    console.log(JSON.stringify({ code, stderr }));
    process.exit();
  });
  ${body}`;
