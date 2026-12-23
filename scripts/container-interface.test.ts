import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("native argv", () => {
  it("passes whitespace and shell-shaped filenames literally without a shell command", () => {
    const scratch = mkdtempSync(join(tmpdir(), "native-argv-"));
    onTestFinished(() => rmSync(scratch, { force: true, recursive: true }));
    const output = join(scratch, "argv.json"),
      marker = join(scratch, "must-not-execute");
    const args = ["space in filename", `literal $(touch ${marker})`];
    const writer =
      "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))";
    const module = join(root, "scripts/run.ts");
    const program = `import { run } from ${JSON.stringify(module)}; run(${JSON.stringify(
      scratch,
    )}, process.execPath, ${JSON.stringify(["-e", writer, output, ...args])});`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
      cwd: scratch,
      encoding: "utf8",
      env: { ...process.env, COMMAND: `touch ${marker}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(args);
    expect(existsSync(marker)).toBe(false);
  });
});
