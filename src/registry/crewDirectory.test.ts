import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import {
  claudeLaunchDirectory,
  codexNativeDirectory,
  crewWorkingDirectory,
} from "./crewDirectory.ts";

describe("crew working directory", () => {
  it("is the app's directory for every crew, including a monorepo app's subdirectory", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "crew-directory-")));
    const root = join(base, "workspace");
    const config = validateConfig({
      apps: {
        ada: { defaultCrew: "tech", path: "monorepo/ada", crews: ["art", "tech"] },
        game: { defaultCrew: "tech", path: "../game", crews: ["art", "tech"] },
        kit: { path: "../kit" },
        workspace: { path: ".", short: "work" },
      },
      schema: 3,
    });
    const directory = (crew: string) => crewWorkingDirectory(root, config, crew);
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
