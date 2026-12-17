import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  catalogHash,
  loadCatalog,
  renderBrief,
  roleContract,
} from "../scripts/role-catalog.mjs";

const roleContext = {
  root: "/workspace",
  role: "reports/publisher",
  harness: "codex",
  id: "fixture-conversation",
  cwd: "/workspace/reports",
  worktree: "/workspace/reports/.worktrees/publisher",
  checkpoint:
    "/workspace/.coordination-kit/handoffs/reports/publisher/current.md",
  registryRevision: 41,
  held: true,
};

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-catalog-"));
  t.after(() => rmSync(root, { recursive: true }));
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
  assert.doesNotMatch(brief, /registry\.json/);
  assert.doesNotMatch(
    brief,
    /undefined|game policies|delivery operator|Workspace Kit opens/,
  );
});

test("an instance defines exact roles, mappings, tools and relative references", (t) => {
  const root = workspace(t);
  const profile = {
    schema: 1,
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
    references: [
      { label: "Publishing guide", path: "team/publishing.md#review" },
    ],
  };
  writeFileSync(join(root, "roles.json"), JSON.stringify(profile));
  const catalog = loadCatalog(root);
  assert.equal(roleContract(catalog, "reports/publisher").type, "reporting");
  assert.equal(
    roleContract(catalog, "other/publisher").type,
    "other/publisher",
  );
  assert.equal(
    roleContract(catalog, "reports/reviewer").purpose,
    "Review final copy.",
  );
  assert.equal(catalogHash(catalog), catalogHash({ ...profile, workflow: [] }));
  assert.notEqual(
    catalogHash(catalog),
    catalogHash({ ...profile, roleTypes: {} }),
  );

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
  const badProfiles = [
    [{ schema: 1, roleTypes: { reviewer: "missing" } }, /Unknown role type/],
    [
      { schema: 1, roles: { reviewer: { tools: { required: ["missing"] } } } },
      /Unknown or repeated tool/,
    ],
    [
      { schema: 1, references: [{ label: "External", path: "../policy.md" }] },
      /relative workspace paths/,
    ],
  ];
  for (const [profile, expected] of badProfiles)
    assert.throws(() => renderBrief(profile, roleContext), expected);
  assert.throws(
    () => renderBrief({ schema: 1 }, { ...roleContext, held: undefined }),
    /Complete explicit startup context/,
  );
});
