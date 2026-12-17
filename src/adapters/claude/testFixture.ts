// Test scaffolding for the Claude adapter: a scratch game-coordinator that configures
// `game-coordinator` as its coordinator, with a registry and a fake `claude` executable whose
// `agents --json` lists the coordinator and the Archie tech as idle. Used only by tests.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  coordinatorConfig,
  makeFixture,
  registryInput,
  TEST_CLOCK,
  writeFixtureJson,
} from "../../core/testFixtures.ts";
import { createRegistry, type Registry } from "../../registry/index.ts";

export const RECIPIENT = CLAUDE_COORDINATOR;

export interface ClaudeFixture {
  readonly base: string;
  readonly layout: Layout;
  readonly env: NodeJS.ProcessEnv;
}

function idle(sessionId: string): Record<string, unknown> {
  return { kind: "interactive", sessionId, status: "idle" };
}

export function claudeFixture(): ClaudeFixture {
  const { base, root } = makeFixture();
  writeFixtureJson(join(root, "coordination-kit.json"), {
    ...coordinatorConfig(),
    coordinator: "game-coordinator",
  });
  const layout = loadLayout(root);
  createRegistry(
    TEST_CLOCK,
    layout,
    registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
  );
  const fake = join(base, "fake-claude");
  const listing = join(base, "agents.json");
  writeFileSync(listing, JSON.stringify([idle(RECIPIENT), idle(CLAUDE_TECH)]));
  writeFileSync(fake, `#!/bin/sh\n[ "$1 $2" = "agents --json" ] || exit 64\ncat "${listing}"\n`);
  chmodSync(fake, 0o755);
  return { base, env: { CLAUDE_BIN: fake, PATH: process.env.PATH ?? "/usr/bin:/bin" }, layout };
}
