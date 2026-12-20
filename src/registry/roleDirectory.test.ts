import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import { codexNativeDirectory, roleWorkingDirectory } from "./roleDirectory.ts";

describe("role working directory", () => {
  it("is the app's directory for every role, including a monorepo app's subdirectory", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "role-directory-")));
    const root = join(base, "workspace");
    const config = validateConfig({
      apps: {
        ada: { defaultRole: "tech", path: "monorepo/ada", roles: ["art", "tech"] },
        game: { defaultRole: "tech", path: "../game", roles: ["art", "tech"] },
        kit: { path: "../kit" },
        workspace: { path: ".", short: "work" },
      },
      schema: 2,
    });
    const directory = (role: string) => roleWorkingDirectory(root, config, role);
    expect(directory("game/art")).toBe(join(base, "game"));
    expect(directory("game/tech")).toBe(join(base, "game"));
    expect(directory("kit")).toBe(join(base, "kit"));
    expect(directory("workspace")).toBe(root);
    expect(directory("ada/art")).toBe(join(root, "monorepo/ada"));
    expect(codexNativeDirectory(root, config, "game/tech")).toBe(join(base, "game"));
    expect(codexNativeDirectory(root, config, "kit")).toBe(root);
    expect(codexNativeDirectory(root, config, "workspace")).toBe(root);
    expect(codexNativeDirectory(root, config, "ada/art")).toBe(join(root, "monorepo/ada"));
  });
});
