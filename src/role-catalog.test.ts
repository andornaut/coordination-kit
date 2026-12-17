import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { catalogHash, renderBrief, roleContract } from "./role-catalog.ts";
import { loadCatalog } from "./workspace-settings.ts";

const roleContext = {
  root: "/workspace",
  cli: "/workspace/node_modules/@andornaut/coordination-kit/dist/cli.js",
  role: "reports/publisher",
  harness: "codex",
  id: "fixture-conversation",
  cwd: "/workspace/reports",
  worktree: "/workspace/reports/.worktrees/publisher",
  checkpoint: "/workspace/.coordination-kit/handoffs/reports/publisher/current.md",
  registryRevision: 41,
  held: true,
};

// A workspace whose workspace-kit.json holds the given role catalog, if any.
function workspace(t: TestContext, briefs?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-catalog-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 2, briefs }));
  return root;
}

test("an absent catalog supplies a minimal brief for a single registered role", (t) => {
  const catalog = loadCatalog(workspace(t));
  const contract = roleContract(catalog, roleContext.role);
  assert.equal(contract.name, roleContext.role);
  assert.deepEqual(contract.tools, { required: [], whenNeeded: [] });

  const brief = renderBrief(catalog, roleContext);
  assert.match(brief, /reports\/publisher on codex/);
  assert.match(brief, /fixture-conversation\. Registry revision 41/);
  assert.match(brief, /Preserve the handoff hold/);
  assert.match(brief, /reports\/\.worktrees\/publisher/);
  assert.match(brief, /^Checkpoint \.coordination-kit\/handoffs\//m);
  assert.match(
    brief,
    /^Use node '\/workspace\/node_modules\/@andornaut\/coordination-kit\/dist\/cli\.js' --root '\/workspace'$/m,
  );
  assert.doesNotMatch(brief, /registry\.json/);
  assert.doesNotMatch(brief, /undefined|game policies|delivery operator|Workspace Kit opens/);
});

test("an instance defines exact roles, mappings, tools and relative references", (t) => {
  const profile = {
    roles: {
      reporting: {
        name: "Reporter",
        purpose: "Publish the weekly report.",
        tools: { required: ["local-report"], whenNeeded: [] },
      },
      "reports/reviewer": { purpose: "Review final copy." },
    },
    roleTypes: { "reports/publisher": "reporting" },
    tools: { "local-report": { description: "Check the local report." } },
    references: [{ label: "Publishing guide", path: "team/publishing.md#review" }],
  };
  const root = workspace(t, profile);
  const catalog = loadCatalog(root);
  assert.equal(roleContract(catalog, "reports/publisher").type, "reporting");
  assert.equal(roleContract(catalog, "other/publisher").type, "other/publisher");
  assert.equal(roleContract(catalog, "reports/reviewer").purpose, "Review final copy.");
  assert.equal(catalogHash(catalog), catalogHash({ ...profile, workflow: [] }));
  assert.notEqual(catalogHash(catalog), catalogHash({ ...profile, roleTypes: {} }));

  const brief = renderBrief(catalog, {
    ...roleContext,
    contacts: [{ role: "reports/reviewer" }],
    tools: [{ id: "local-report", status: "unavailable", required: true }],
  });
  assert.match(brief, /Publish the weekly report/);
  assert.match(brief, /reports\/reviewer/);
  assert.match(brief, /local-report is unavailable/);
  assert.match(brief, /\[Publishing guide\]\(team\/publishing\.md#review\)/);
});

test("explicit invalid role or reference metadata fails before a brief is rendered", () => {
  const badProfiles: [unknown, RegExp][] = [
    [{ roleTypes: { reviewer: "missing" } }, /Unknown role type/],
    [{ roles: { reviewer: { tools: { required: ["missing"] } } } }, /Unknown or repeated tool/],
    [{ references: [{ label: "External", path: "../policy.md" }] }, /relative workspace paths/],
    [{ schema: 1 }, /Unknown role catalog keys: schema/],
  ];
  for (const [profile, expected] of badProfiles) {
    assert.throws(() => renderBrief(profile, roleContext), expected);
  }
  assert.throws(
    () => renderBrief({}, { ...roleContext, held: undefined }),
    /Complete explicit startup context/,
  );
});
