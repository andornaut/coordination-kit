// CLI entry, usage and coordinator root resolution.

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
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
    install(root, '{"type":"module"}', 'console.log("pinned path ok");\n');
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
