// CLI entry, usage and coordinator root resolution.

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { CLI, projectCommand, bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      out.push(path);
      try {
        walk(path);
      } catch {
        // Not a directory.
      }
    }
  };
  walk(root);
  return out;
}

describe("entry", () => {
  const workspace = workspaces();

  it("help requires no configuration, state or runtime writes", async () => {
    const ws = workspace();
    const commands = ["--help", "help"].map((word) => bare(ws, [word]));
    const before = tree(ws.root);
    for (const command of commands) {
      const result = await execute(command);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
    }
    expect(tree(ws.root)).toEqual(before);
    const help = commands[0]!;
    const closedOutput = await execute({
      ...help,
      argv: ["bash", "-o", "pipefail", "-c", '"$@" | :', "coordination-kit", ...help.argv],
    });
    expect(closedOutput).toMatchObject({ code: 0, stderr: "" });
    for (const command of [
      bare(ws, ["invalid"]),
      bare(ws, ["run", "--game", ws.game]),
      projectCommand(ws, ["invalid", "verb"]),
    ]) {
      const result = await execute(command);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      // One error line and one hint, never the full usage.
      expect(result.stderr).toMatch(
        /^coordination-kit: unknown command "\w+"\nHint: run coordination-kit --help\n$/,
      );
    }
  });

  it("the built CLI takes its root from COORDINATION_KIT_WORKSPACE", async () => {
    const ws = workspace();
    const ok = projectCommand(ws, ["session", "list"]);
    const result = await execute({
      ...ok,
      argv: [process.execPath, ok.argv[1]!, "question", "list"],
      cwd: ws.root,
      env: { ...ws.baseEnv(), COORDINATION_KIT_WORKSPACE: ws.coordinator },
    });
    expect(result.code, result.stderr).toBe(0);
  });
});

describe("pinned entry", () => {
  const workspace = workspaces();
  const METADATA_ERROR =
    "the pinned package.json is missing, broken or unreadable: reinstall the pinned package";
  const DIST_ERROR =
    "the pinned dist/cli.js is missing or unreadable: reinstall the pinned package";
  const { version } = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
    version: string;
  };

  const install = (root: string, metadata: string | undefined, source?: string): string => {
    const directory = join(root, "node_modules/@andornaut/coordination-kit");
    mkdirSync(join(directory, "dist"), { recursive: true });
    if (metadata !== undefined) {
      writeFileSync(join(directory, "package.json"), metadata);
    }
    if (source !== undefined) {
      writeFileSync(join(directory, "dist/cli.js"), source);
    }
    return join(directory, "dist/cli.js");
  };
  const run = (root: string, env: Record<string, string>, args: readonly string[], cli = CLI) =>
    execute({ argv: [process.execPath, cli, ...args], cwd: root, env });
  const gitRoot = (parent: string, name: string): string => {
    const root = join(parent, name);
    execFileSync("git", ["init", "--quiet", root], {
      env: { HOME: parent, PATH: process.env.PATH ?? "" },
    });
    writeFileSync(join(root, ".gitignore"), "/.*-kit/\n");
    return root;
  };

  it.each([undefined, "{", "null", '{"version":1}'])(
    "curates broken metadata %s without a stack trace",
    async (metadata) => {
      const ws = workspace();
      install(ws.coordinator, metadata, "");
      const result = await run(ws.coordinator, ws.baseEnv(), ["status"]);
      expect(result).toMatchObject({
        code: 1,
        stdout: "",
        stderr: `coordination-kit: ${METADATA_ERROR}\n`,
      });
    },
  );

  it("curates a missing pinned dist/cli.js", async () => {
    const ws = workspace();
    install(ws.coordinator, '{"type":"module"}');
    const result = await run(ws.coordinator, ws.baseEnv(), ["status"]);
    expect(result).toMatchObject({
      code: 1,
      stdout: "",
      stderr: `coordination-kit: ${DIST_ERROR}\n`,
    });
  });

  it("preserves a pinned module evaluation error", async () => {
    const ws = workspace();
    install(ws.coordinator, '{"type":"module"}', 'throw new Error("EVALUATION_FAILURE");\n');
    const result = await run(ws.coordinator, ws.baseEnv(), ["status"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Error: EVALUATION_FAILURE");
    expect(result.stderr).not.toContain("could not be imported");
  });

  it("preserves a pinned main runtime rejection", async () => {
    const ws = workspace();
    const failure = 'process.stdout.write = () => { throw new Error("MAIN_RUNTIME_FAILURE"); };\n';
    const bundle = readFileSync(CLI, "utf8");
    const source = bundle.startsWith("#!")
      ? bundle.replace("\n", `\n${failure}`)
      : failure + bundle;
    install(ws.coordinator, '{"type":"module"}', source);
    const result = await run(ws.coordinator, ws.baseEnv(), ["--version"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Error: MAIN_RUNTIME_FAILURE");
    expect(result.stderr).not.toContain("could not be imported");
  });

  it("preserves curated option and root errors", async () => {
    const ws = workspace();
    install(ws.coordinator, "{", "");
    const option = await run(ws.coordinator, ws.baseEnv(), ["--format", "yaml", "status"]);
    expect(option.code).toBe(2);
    expect(option.stderr).toContain("--format must be text or json");
    expect(option.stderr).not.toContain(METADATA_ERROR);
    const root = join(ws.root, "broken-root");
    mkdirSync(join(root, ".coordination-kit"), { recursive: true });
    writeFileSync(join(root, ".coordination-kit/workspace.json"), "{");
    install(root, "{", "");
    const unreadable = await run(root, ws.baseEnv(), ["status"]);
    expect(unreadable.code).toBe(3);
    expect(unreadable.stderr).toContain("workspace-unknown");
    expect(unreadable.stderr).toContain(".coordination-kit/workspace.json");
    expect(unreadable.stderr).not.toContain(METADATA_ERROR);
  });

  it("supports pathToFileURL for a pinned path with spaces, # and %", async () => {
    const ws = workspace();
    const root = join(ws.root, "pinned #% workspace");
    mkdirSync(root, { recursive: true });
    install(root, '{"type":"module"}', 'console.log("pinned path ok");\nprocess.exitCode = 0;\n');
    writeFileSync(join(root, "coordination-kit.json"), "{}");
    const result = await run(root, ws.baseEnv(), ["status"]);
    expect(result).toMatchObject({ code: 0, stdout: "pinned path ok\n", stderr: "" });
  });

  it("preserves newer-init upgrade in both directions", async () => {
    const ws = workspace();
    const env = { ...ws.baseEnv(), PATH: process.env.PATH ?? "" };
    const older = gitRoot(ws.root, "older-pin");
    install(older, '{"version":"0.1.0"}', 'console.log("older pinned init");\n');
    const upgraded = await run(older, env, ["init"]);
    expect(upgraded.code, upgraded.stderr).toBe(0);
    expect(upgraded.stdout).not.toContain("older pinned init");
    expect(readFileSync(join(older, "coordination-kit.json"), "utf8")).toContain('"schema": 4');
    const newer = gitRoot(ws.root, "newer-pin");
    install(
      newer,
      '{"version":"999.0.0"}',
      'console.log("newer pinned init");\nprocess.exitCode = 3;\n',
    );
    const handedOver = await run(newer, env, ["init"]);
    expect(handedOver).toMatchObject({ code: 3, stdout: "newer pinned init\n", stderr: "" });
  });

  it("runs the user's command in a workspace that uses it, whose upgrade is npm's", async () => {
    const ws = workspace();
    // The kit's own checkout: its name is no pin. Its package.json also names a pin that is not used.
    const root = gitRoot(ws.root, "coordination-kit");
    const manifest = JSON.stringify({
      devDependencies: { "@andornaut/coordination-kit": "0.1.0" },
      name: "@andornaut/coordination-kit",
    });
    writeFileSync(join(root, "package.json"), manifest);
    install(root, '{"version":"0.1.0"}', 'console.log("pinned");\n');
    writeFileSync(
      join(root, "coordination-kit.json"),
      JSON.stringify({ kit: "path", projects: { sample: { path: "." } }, schema: 4 }),
    );
    const bin = join(ws.root, "global/bin");
    mkdirSync(bin, { recursive: true });
    const env = { ...ws.baseEnv(), PATH: `${bin}:${process.env.PATH}` };
    const upgrade =
      "npm install --global --ignore-scripts " +
      `https://github.com/andornaut/coordination-kit/releases/download/v${version}/coordination-kit-${version}.tgz\n`;

    // The first command found ends the search, so one of this machine plays no part.
    writeFileSync(join(bin, "coordination-kit"), "");
    expect(await run(root, env, ["status"])).toMatchObject({
      code: 1,
      stderr: `coordination-kit: the workspace uses the coordination-kit command, and npm installed none on PATH: run ${upgrade}`,
    });

    const own = 'console.log("the command");\nprocess.exitCode = 0;\n';
    const cli = install(join(ws.root, "global"), '{"type":"module","version":"0.49.3"}', own);
    rmSync(join(bin, "coordination-kit"));
    symlinkSync(cli, join(bin, "coordination-kit"));
    for (const word of ["status", "init"]) {
      expect(await run(root, env, [word])).toMatchObject({
        code: 1,
        stderr: `coordination-kit: the workspace uses the coordination-kit command, whose version 0.49.3 is older than ${version}: run ${upgrade}`,
      });
    }
    install(join(ws.root, "global"), '{"type":"module","version":"0.50.0"}', own);
    expect(await run(root, env, ["status"])).toMatchObject({ code: 0, stdout: "the command\n" });

    cpSync(dirname(CLI), dirname(cli), { recursive: true });
    writeFileSync(
      join(dirname(cli), "../package.json"),
      JSON.stringify({ type: "module", version }),
    );
    const command = join(bin, "coordination-kit");
    const initialized = await run(root, env, ["init"], command);
    expect(initialized.code, initialized.stderr).toBe(0);
    expect(initialized.stdout).toContain(` ${command} --workspace ${root} check\n`);
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(manifest);

    // The path that the kit prints runs that command, also from a shell that finds another one first.
    const other = install(join(ws.root, "other"), '{"type":"module","version":"0.49.3"}', own);
    mkdirSync(join(ws.root, "other/bin"));
    symlinkSync(other, join(ws.root, "other/bin/coordination-kit"));
    const shell = { ...env, PATH: `${join(ws.root, "other/bin")}:${env.PATH}` };
    expect((await run(root, shell, ["check"])).stderr).toContain("0.49.3 is older than");
    const checked = await run(root, shell, ["init"], command);
    expect(checked).toMatchObject({ code: 0 });
    expect(checked.stdout).toContain(` ${command} --workspace ${root} check\n`);
  });

  it("hands over once, with the workspace that it found, and not in the environment", async () => {
    const ws = workspace();
    install(
      ws.coordinator,
      '{"type":"module"}',
      `const handover = globalThis[Symbol.for("coordination-kit.workspace")];
console.log(JSON.stringify({ env: JSON.stringify(process.env).includes(handover.root), handover }));
process.exitCode = 0;
`,
    );
    const pinned = join(ws.coordinator, "node_modules/@andornaut/coordination-kit/dist/cli.js");
    const root = realpathSync(ws.coordinator);
    const first = await execute({
      argv: [process.execPath, CLI, "--workspace", ws.coordinator, "status"],
      cwd: ws.home,
      env: ws.baseEnv(),
    });
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({
      env: false,
      handover: { pinned: realpathSync(pinned), root: ws.coordinator },
    });

    // The copy that receives it neither looks nor hands over, though the folder is in no workspace.
    const start = (receiver: string) =>
      `globalThis[Symbol.for("coordination-kit.workspace")] = ${JSON.stringify({ pinned: receiver, root })};
process.argv.splice(1, 0, "node");
await import(${JSON.stringify(pathToFileURL(CLI).href)});`;
    const words = ["--input-type=module", "-e"];
    const received = await execute({
      argv: [process.execPath, ...words, start(CLI), "session", "list", "--format=json"],
      cwd: ws.home,
      env: ws.baseEnv(),
    });
    expect(received.code, received.stderr).toBe(0);
    expect(JSON.parse(received.stdout)).toMatchObject({ workspace: root });
    // An older copy between them that chose another one.
    const passed = await execute({
      argv: [process.execPath, ...words, start("/older/dist/cli.js"), "status"],
      cwd: ws.home,
      env: ws.baseEnv(),
    });
    expect(passed).toMatchObject({
      code: 1,
      stderr: `coordination-kit: /older/dist/cli.js is an older copy, which handed the command on to ${CLI}: upgrade Coordination Kit in ${root}\n`,
      stdout: "",
    });
  });

  it("hands over that no known workspace has what the command names", async () => {
    const ws = workspace();
    copyFileSync(CLI, install(ws.coordinator, JSON.stringify({ type: "module", version }), ""));
    const id = "00000000-0000-4000-8000-0000000000f3";
    for (const [args, code] of [
      [["msg", "show", id], "message-unknown"],
      [["question", "answer", id, "--text", "x"], "question-unknown"],
    ] as const) {
      const result = await run(ws.coordinator, ws.baseEnv(), args);
      expect(result).toMatchObject({
        code: 3,
        stderr: `coordination-kit: no known workspace has it: ${id} (${code})\n`,
      });
    }
  });

  it("ends with an error when an older pinned copy hands the command back", async () => {
    const ws = workspace();
    const pinned = install(
      ws.coordinator,
      '{"type":"module"}',
      `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`,
    );
    const result = await run(ws.coordinator, ws.baseEnv(), ["msg", "list", "--peek"]);
    expect(result).toMatchObject({
      code: 1,
      stderr: `coordination-kit: ${realpathSync(pinned)} is an older copy, which handed the command on to ${CLI}: upgrade Coordination Kit in ${realpathSync(ws.coordinator)}\n`,
      stdout: "",
    });
  });

  it("runs the same realpath without handing over again", async () => {
    const ws = workspace();
    const root = gitRoot(ws.root, "same-pin");
    const pinned = install(root, JSON.stringify({ version }), "");
    copyFileSync(CLI, pinned);
    const result = await run(root, ws.baseEnv(), ["--version"], pinned);
    expect(result).toMatchObject({ code: 0, stdout: `${version}\n`, stderr: "" });
  });
});

describe.skipIf(!existsSync("/dev/full"))("output", () => {
  const workspace = workspaces();

  it("that cannot be written fails with one line", async () => {
    const help = bare(workspace(), ["--help"]);
    const full = { ...help, argv: ["sh", "-c", '"$@" >/dev/full', "sh", ...help.argv] };
    expect(await execute(full)).toMatchObject({
      code: 1,
      stderr: "coordination-kit: the output could not be written (ENOSPC)\n",
    });
  });
});
