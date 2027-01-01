import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { test, vi } from "vitest";

import { userStateDirectory } from "../../core/configuration/findWorkspace.ts";
import { holdLock } from "../../core/files/lock.ts";
import { scratchDirectory, writeUserConfig } from "../../core/testFixtures.ts";
import type { Harness } from "../../registry/schema.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { codes, id, workspace } from "../testing/workspace.ts";
import { workspaceLayout } from "../workspace.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { updateHarness } from "./update.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

const start = command(runStart);
const restart = command(runRestart);

test("a start and a restart first update the harnesses that they launch", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  const updated: Harness[] = [];
  const notices: string[] = [];
  ports.notice = (line) => notices.push(line);
  ports.updateHarness = async (harness) => {
    updated.push(harness);
  };
  await run(start, "--harness", "claude");
  assert.deepEqual(updated.splice(0), ["claude"]);
  assert.deepEqual(notices, ["updating claude"]);
  // It runs already.
  await run(start, "--harness", "claude");
  assert.deepEqual(updated.splice(0), []);
  await run(restart, "ada");
  assert.deepEqual(updated.splice(0), ["claude"]);
  // A server has its sessions.
  await run(start, "--harness", "pi-roam");
  assert.deepEqual(updated.splice(0), []);
  // A restart of the app server would end the turn.
  ports.codexBusy = async () => true;
  await run(start, "--harness", "codex");
  assert.deepEqual(updated.splice(0), []);
  writeUserConfig({ autoUpdate: false });
  await run(restart, "ada", "--harness", "claude");
  assert.deepEqual(updated, []);
});

test("Grok is not updated while a window of the kit runs", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  const updated: Harness[] = [];
  ports.updateHarness = async (harness) => {
    updated.push(harness);
  };
  // The name of the file that is run is the name of the process.
  const program = join(scratchDirectory("ck-grok-"), "grok");
  symlinkSync("/bin/sh", program);
  const args = [
    "-c",
    "echo ready; read _",
    "grok",
    "--leader-socket",
    "/h/leader-kit-10000000-mk3x9a1b.sock",
  ];
  const child = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
  await once(child.stdout, "data");
  await run(start, "--harness", "grok");
  assert.deepEqual(updated, []);
  child.stdin.end();
  await once(child, "exit");
  await run(restart, "ada");
  assert.deepEqual(updated, ["grok"]);
});

test("a start that is refused updates nothing", async (t) => {
  const { frontend, ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  await run(start, "--harness", "claude");
  const updated: Harness[] = [];
  ports.updateHarness = async (harness) => {
    updated.push(harness);
  };
  const chosen = command((own, request) =>
    runStart(own, { ...request, choice: { model: "opus" } }),
  );
  frontend("ada").exit();
  await assert.rejects(run(chosen, "--harness", "claude"), /ada \(claude\) exists/);
  await assert.rejects(run(start, "--harness", "claude", "--trust", "/"), /no selected session/);
  assert.deepEqual(updated, []);
});

test("two starts do not update a harness at the same time", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  let running = 0;
  let most = 0;
  ports.updateHarness = async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((done) => {
      setTimeout(done, 100);
    });
    running -= 1;
  };
  await Promise.allSettled([1, 2].map(() => run(start, "--harness", "claude")));
  assert.equal(most, 1);
});

test("a command says that it waits for another update", async (t) => {
  const { ports, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
    role("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
  ]);
  const notices: string[] = [];
  let release = () => {};
  ports.notice = (line) => {
    notices.push(line);
    if (line.startsWith("waiting")) {
      release();
    }
  };
  ports.updateHarness = () =>
    new Promise((done) => {
      release = done;
      setTimeout(done, 5000);
    });
  const first = run(start, "ada");
  while (notices.length === 0) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((done) => {
      setTimeout(done, 10);
    });
  }
  ports.updateHarness = async () => undefined;
  await Promise.allSettled([first, run(start, "ops")]);
  assert.deepEqual(notices, [
    "updating claude",
    "waiting for another command that updates claude",
    "updating claude",
  ]);
});

test("a start and a restart that another command keeps out update nothing", async (t) => {
  const { ports, root, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const updated: Harness[] = [];
  ports.updateHarness = async (harness) => {
    updated.push(harness);
  };
  ports.lockWaits = { lifecycle: 0.1 };
  const state = workspaceLayout({ root });
  await withWorkspaceLifecycle(state, async () => {
    const refusal = /Another command is changing sessions/;
    await Promise.all([
      assert.rejects(run(start, "ada"), refusal),
      assert.rejects(run(restart, "ada"), refusal),
    ]);
  });
  assert.deepEqual(updated, []);
});

test("an update that another one keeps out for too long is a warning", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  ports.lockWaits = { update: 0.1 };
  ports.updateHarness = async () => assert.fail("two updates at once");
  const directory = userStateDirectory();
  mkdirSync(directory, { recursive: true });
  const other = holdLock(join(directory, "update-claude.lock"));
  t.onTestFinished(() => other.release());
  const { code, report } = await run(start, "--harness", "claude");
  assert.equal(code, 0);
  assert.deepEqual(codes({ problems: report.warnings }), ["harness-not-updated"]);
  assert.match(report.warnings[0].message, /lock is held by another process/);
});

test("a failed update is a warning, and the session starts", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  ports.updateHarness = async () => {
    throw new Error("no network");
  };
  const { code, report } = await run(start, "--harness", "claude");
  assert.equal(code, 0);
  assert.deepEqual(codes({ problems: report.warnings }), ["harness-not-updated"]);
});

test("an update that fails gives the last line that it printed", async () => {
  const bin = join(scratchDirectory("update-"), "bin");
  mkdirSync(bin);
  const file = join(bin, "codex");
  writeFileSync(file, '#!/bin/sh\necho "trying $1" >&2\necho "no route" >&2\nexit 1\n');
  chmodSync(file, 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  await assert.rejects(updateHarness("codex", env), { message: "codex update: no route" });
  writeFileSync(file, "#!/bin/sh\necho downloading\nexec sleep 60\n");
  await assert.rejects(updateHarness("codex", env, 500), {
    message: "codex update: stopped after 0.5 s",
  });
});

test("an update that ignores SIGTERM ends at the limit, with the process that it started", async () => {
  const base = scratchDirectory("update-");
  const bin = join(base, "bin");
  mkdirSync(bin);
  const file = join(bin, "codex");
  const child = join(base, "child");
  writeFileSync(
    file,
    `#!/bin/sh\ntrap "" TERM\nsleep 60 &\necho $! >${child}\nwhile :; do sleep 0.1; done\n`,
  );
  chmodSync(file, 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  await assert.rejects(updateHarness("codex", env, 500, 300), {
    message: "codex update: stopped after 0.5 s",
  });
  const pid = Number(readFileSync(child, "utf8"));
  await vi.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }));
  // One that ends well can leave a process that holds its output.
  writeFileSync(file, "#!/bin/sh\nsleep 5 &\n");
  const started = Date.now();
  await updateHarness("codex", env, 4000);
  assert.ok(Date.now() - started < 4000);
});

test.each(["SIGHUP", "SIGINT", "SIGTERM"] as const)(
  "%s ends every update, also one that ignores SIGTERM, before the command",
  async (signal) => {
    const base = scratchDirectory("update-");
    const bin = join(base, "bin");
    mkdirSync(bin);
    const pidOf = (name: string) => Number(readFileSync(join(base, name), "utf8"));
    for (const [name, trap] of [
      ["codex", 'trap "" HUP INT TERM'],
      ["claude", ":"],
    ] as const) {
      const file = join(bin, name);
      const pid = join(base, name);
      writeFileSync(
        file,
        `#!/bin/sh\n${trap}\necho $$ >${pid}.new\nmv ${pid}.new ${pid}\nwhile :; do sleep 0.1; done\n`,
      );
      chmodSync(file, 0o755);
    }
    const script = `
      import { updateHarness } from ${JSON.stringify(join(import.meta.dirname, "update.ts"))};
      const env = { PATH: ${JSON.stringify(`${bin}:/usr/bin:/bin`)} };
      await Promise.allSettled(
        ["codex", "claude"].map((name) => updateHarness(name, env, 60_000, 300)),
      );
      console.log("went on");
    `;
    const starter = spawn(process.execPath, ["--input-type=module", "--eval", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let printed = "";
    starter.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      printed += chunk;
    });
    await vi.waitFor(
      () => assert.ok(["codex", "claude"].every((name) => existsSync(join(base, name)))),
      10_000,
    );
    starter.kill(signal);
    assert.deepEqual(await once(starter, "close"), [null, signal]);
    assert.equal(printed, "");
    // A killed process keeps its ID until init reaps it.
    await vi.waitFor(() => {
      for (const name of ["codex", "claude"]) {
        assert.throws(() => process.kill(pidOf(name), 0), { code: "ESRCH" }, name);
      }
    }, 2000);
  },
  20_000,
);
