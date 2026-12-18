// Test scaffolding for the Claude adapter: a scratch game-coordinator, the app at `.` whose role
// receives wake failure reports, with a registry. Used only by tests.
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  makeFixture,
  registryInput,
  TEST_CLOCK,
} from "../../core/testFixtures.ts";
import type { Registry } from "../../registry/schema.ts";
import { createRegistry } from "../../registry/store.ts";

export const RECIPIENT = CLAUDE_COORDINATOR;

export interface ClaudeFixture {
  readonly base: string;
  readonly layout: Layout;
}

export function claudeFixture(): ClaudeFixture {
  const { base, root } = makeFixture();
  const layout = loadLayout(root);
  createRegistry(
    TEST_CLOCK,
    layout,
    registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
  );
  return { base, layout };
}
