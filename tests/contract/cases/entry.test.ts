// CLI entry, usage and coordinator root resolution.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { projectCommand, bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";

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

  it("the built CLI takes its root from COORDINATION_KIT_ROOT", async () => {
    const ws = workspace();
    const ok = projectCommand(ws, ["session", "check"]);
    const result = await execute({
      ...ok,
      argv: [process.execPath, ok.argv[1]!, "question", "list"],
      cwd: ws.root,
      env: { ...ws.baseEnv(), COORDINATION_KIT_ROOT: ws.coordinator },
    });
    expect(result.code, result.stderr).toBe(0);
  });
});
