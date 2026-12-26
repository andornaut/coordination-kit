import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import { claudeLaunchDirectory, codexNativeDirectory, workingDirectory } from "./roleDirectory.ts";

describe("role working directory", () => {
  it("is the project's directory for every role, including a monorepo project's subdirectory", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "role-directory-")));
    const root = join(base, "workspace");
    const config = validateConfig({
      projects: {
        ada: { defaultRole: "tech", path: "monorepo/ada", roles: ["art", "tech"] },
        game: { defaultRole: "tech", path: "../game", roles: ["art", "tech"] },
        kit: { path: "../kit" },
        workspace: { path: ".", short: "work" },
      },
      schema: 4,
    });
    const directory = (address: string) => workingDirectory(root, config, address);
    expect(directory("game/art")).toBe(join(base, "game"));
    expect(directory("game/tech")).toBe(join(base, "game"));
    expect(directory("kit")).toBe(join(base, "kit"));
    expect(directory("workspace")).toBe(root);
    expect(directory("ada/art")).toBe(join(root, "monorepo/ada"));
    for (const grouped of [codexNativeDirectory, claudeLaunchDirectory]) {
      expect(grouped(root, config, "game/tech")).toBe(join(base, "game"));
      expect(grouped(root, config, "kit")).toBe(root);
      expect(grouped(root, config, "workspace")).toBe(root);
      expect(grouped(root, config, "ada/art")).toBe(join(root, "monorepo/ada"));
    }
  });
});
