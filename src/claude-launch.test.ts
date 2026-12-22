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
  hooksDisabled,
  promptHook,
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

test("each launch replaces or removes the prompt of an earlier one", (t) => {
  const { cwd, dir, env, project } = checkout(t);
  project(sessionStart({ hooks: [command("own")] }));
  const layout = { stateDir: join(dir, "state") };
  const session = { harness: "claude" as const, id: "conversation", cwd, launchCwd: dir };
  const promptFile = join(dir, "state/session-frontends/conversation.prompt.txt");
  const settingsFile = join(dir, "state/session-frontends/conversation.settings.json");
  const groups = () => passed(JSON.parse(readFileSync(settingsFile, "utf8")));
  const prepare = () => {
    writeLaunchSettings(layout, session, env, "Prepare");
    assert.equal(readFileSync(promptFile, "utf8"), "Prepare");
    assert.equal(statSync(promptFile).mode & 0o777, 0o600);
    assert.equal(groups().length, 2);
    assert.deepEqual(groups()[1], promptHook(cwd, promptFile));
    assert.doesNotMatch(readFileSync(settingsFile, "utf8"), /Prepare/);
  };
  prepare();
  // The same conversation started without a handoff.
  writeLaunchSettings(layout, session, env);
  assert.equal(existsSync(promptFile), false);
  assert.equal(groups().length, 1);
  assert.doesNotMatch(readFileSync(settingsFile, "utf8"), /asyncRewake/);
  prepare();
  // The same conversation launched in its checkout.
  const inCheckout = { harness: "claude" as const, id: "conversation", cwd };
  assert.equal(writeLaunchSettings(layout, inCheckout, env).settingsFile, undefined);
  assert.equal(existsSync(promptFile), false);
  assert.equal(existsSync(settingsFile), false);
});

test("hooks count as disabled when any settings file of the launch says so", (t) => {
  const { cwd, dir, env, local, project, user } = checkout(t);
  const root = join(dir, "root");
  mkdirSync(join(root, ".claude"), { recursive: true });
  const atRoot = (name: string) => (value: unknown) =>
    writeFileSync(join(root, ".claude", name), JSON.stringify(value));
  assert.equal(hooksDisabled(root, cwd, env), false);
  for (const write of [
    user,
    project,
    local,
    atRoot("settings.json"),
    atRoot("settings.local.json"),
  ]) {
    write({ disableAllHooks: true });
    assert.equal(hooksDisabled(root, cwd, env), true);
    write({ disableAllHooks: false });
    assert.equal(hooksDisabled(root, cwd, env), false);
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

test("the prompt hook delivers the exact prompt once, after the session's process moves", (t) => {
  const { cwd, dir } = checkout(t);
  const marker = join(dir, "executed");
  const prompt = `Prepare 'ho-1' "$HOME" \`touch ${marker}\` $(touch ${marker}) %s \\n end`;
  const promptFile = join(dir, "it's a $(prompt)");
  const run = (body: string, wait: number) =>
    JSON.parse(
      spawnSync(
        process.execPath,
        ["-e", host(body), String(promptHook(cwd, promptFile, wait).hooks[0]!.command)],
        { cwd: dir, encoding: "utf8" },
      ).stdout,
    );
  const move = `setTimeout(() => process.chdir(${JSON.stringify(cwd)}), 500);`;
  writeFileSync(promptFile, prompt);
  // A session that never moves gets nothing.
  assert.deepEqual(run("", 2), { code: 0, stderr: "" });
  assert.equal(existsSync(promptFile), true);
  assert.deepEqual(run(move, 10), { code: 2, stderr: `${prompt}\n` });
  assert.equal(existsSync(promptFile), false);
  assert.equal(existsSync(marker), false);
  // Another session start in the same process finds no prompt.
  assert.deepEqual(run(move, 10), { code: 0, stderr: "" });
});

test("the prompt hook ends without delivery when the session's process exits", async (t) => {
  const { cwd, dir } = checkout(t);
  const promptFile = join(dir, "prompt");
  const result = join(dir, "result");
  writeFileSync(promptFile, "Prepare");
  const hook = String(promptHook(cwd, promptFile, 60).hooks[0]!.command);
  const parent = spawn(
    process.execPath,
    [
      "-e",
      `require("node:child_process").spawn("sh", ["-c", process.argv[1]], { stdio: "ignore" });
       setTimeout(() => process.exit(), 500);`,
      `(${hook}\n)\necho "$?" > '${result}.tmp' && mv '${result}.tmp' '${result}'`,
    ],
    { cwd: dir, stdio: "ignore" },
  );
  await once(parent, "exit");
  for (let checks = 0; checks < 40 && !existsSync(result); checks++) {
    // eslint-disable-next-line no-await-in-loop
    await delay(100);
  }
  assert.equal(readFileSync(result, "utf8"), "0\n");
  assert.equal(existsSync(promptFile), true);
});

test("the prompt hook outlasts both waits of start, and its timeout outlasts the hook", () => {
  const [hook] = promptHook("/app", "/prompt").hooks;
  const wait = Number(/-lt (\d+)/.exec(String(hook!.command))?.[1]);
  assert.ok(wait * 1000 > 60000 + MOVE_TIMEOUT_MS);
  assert.ok(Number(hook!.timeout) > wait);
  assert.equal(hook!.asyncRewake, true);
});
