import { join } from "node:path";

import { coordinatorConfig, makeFixture, writeFixtureJson } from "../testFixtures.ts";
import type { AppEntry } from "./layout.ts";

export function makeWorkspaceFixture(): ReturnType<typeof makeFixture> {
  const fixture = makeFixture();
  const { games, ...config } = coordinatorConfig();
  const apps = Object.fromEntries(
    Object.entries(games as Record<string, AppEntry>).map(([id, entry]) => [
      id,
      { ...entry, roles: entry.roles.map((role) => `${id}/${role}`) },
    ]),
  );
  writeFixtureJson(join(fixture.root, "coordination-kit.json"), { ...config, apps });
  return fixture;
}
