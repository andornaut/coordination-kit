import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "vitest";

import { init, projectRegister } from "../../commands/project/init.ts";
import { systemGit } from "../git.ts";
import { defaultExternalRoot, discoverExternalRoot, loadExternalLayout } from "./external.ts";

test("external init previews without writes and binds runtime to one primary checkout", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-external-test-"));
  try {
    const source = join(scratch, "source");
    const other = join(scratch, "other");
    const env = { ...process.env, XDG_DATA_HOME: join(scratch, "data") };
    const git = systemGit(env);
    for (const root of [source, other]) {
      mkdirSync(root);
      git(root, ["init"]);
    }
    const errors: string[] = [];
    const io = { cwd: source, env, err: (line: string) => errors.push(line), out: () => {} };
    const externalRoot = defaultExternalRoot(git, source, env);
    expect(defaultExternalRoot(git, other, env)).not.toBe(externalRoot);
    expect(await init(io, source, ["--external", "--preview"])).toBe(0);
    expect(existsSync(env.XDG_DATA_HOME)).toBe(false);
    expect(await init(io, source, ["--external"])).toBe(0);
    expect(errors).toEqual([]);
    expect(discoverExternalRoot(git, source, env)).toBe(externalRoot);
    const externalIo = { ...io, externalRoot };
    expect(await init(externalIo, source, [])).toBe(0);
    expect(
      await projectRegister(externalIo, source, [
        "--harness",
        "codex",
        "--native-id",
        "00000000-0000-4000-8000-000000000001",
      ]),
    ).toBe(0);
    expect(loadExternalLayout(source, externalRoot, git)).toMatchObject({
      externalRoot,
      mode: "standalone",
      root: source,
    });
    expect(() => loadExternalLayout(other, externalRoot, git)).toThrow(/not bound/);
    const alias = join(scratch, "alias");
    symlinkSync(source, alias);
    expect(() => discoverExternalRoot(git, source, env, join(alias, "state"))).toThrow(
      /outside Git/,
    );
    expect(git(source, ["status", "--porcelain"])).toBe("");
    expect(
      discoverExternalRoot(git, source, {
        ...env,
        COORDINATION_KIT_EXTERNAL_ROOT: join(scratch, "fallback"),
      }),
    ).toBe(externalRoot);
    writeFileSync(join(source, "coordination-kit.json"), "malformed project config");
    expect(discoverExternalRoot(git, source, env)).toBeUndefined();
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
