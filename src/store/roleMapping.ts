// Only the restored audit consumes this version. No registry writer or sender reads this file.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";

import { type RoleRoute, routeRecipient } from "../adapters/shared/route.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { fsyncDirectory, writeDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import type { Registry } from "../registry/schema.ts";
import type { Store } from "./db.ts";
import { listHolds, questionHoldGuard } from "./decisions/questions.ts";
import { canonicalJson, sha256 } from "./eventCodec.ts";
import { identityLookup } from "./roleIdentity.ts";
import { externalReview, type ReportsEvidence } from "./roleReports.ts";
import { openHandoffsFor } from "./sessions/handoffs.ts";
import { ensure } from "./types.ts";

const FILE = "role-mapping.json";

export type MappingRequest =
  | { readonly mode: "prepare"; readonly directory: string }
  | { readonly mode: "check"; readonly directory: string; readonly expected: string };

function separate(root: string, output: string) {
  for (const path of [relative(root, output), relative(output, root)]) {
    ensure(path === ".." || path.startsWith("../"), "mapping-directory-overlap");
  }
}

export function mappingAudit(
  layout: Layout,
  registry: Registry,
  store: Store,
  route: RoleRoute | null,
  origin: string,
  request: MappingRequest,
  evidenceSha256: string,
  reports: ReportsEvidence | undefined,
  storedRole: string,
  publicRole: string,
) {
  separate(layout.root, request.directory);
  separate(origin, request.directory);
  const identity = identityLookup(layout, registry, storedRole, publicRole);
  const display = identity.publicName;
  const role = identity.storedRole(publicRole);
  const activationBlockers = ["registry-readers-unqualified", "writer-fence-unavailable"];
  if (Object.keys(layout.config.apps).length) {
    activationBlockers.push("app-consumers-unqualified");
  }
  ensure(route?.schema === 2 || reports === undefined, "reports-route-mismatch");
  const handoffs = openHandoffsFor(store, role);
  if (
    handoffs.length ||
    registry.transfers.some(
      (entry) => entry.roles.includes(role) && entry.phase !== "active-confirmed",
    )
  ) {
    activationBlockers.push("handoff-open");
  }
  function reviewRoute() {
    if (!route) {
      return null;
    }
    if (route.schema === 2) {
      ensure(reports, "mapping-external-review-recipient");
      return externalReview(
        layout,
        registry,
        origin,
        route,
        evidenceSha256,
        reports,
        role,
        display,
      );
    }
    return {
      recipient: display(routeRecipient(layout, route)),
      state: route.state,
      targets: route.targets.map(display),
    };
  }
  const review = reviewRoute();
  return {
    activationBlockers,
    busOwners: Object.keys(registry.operations)
      .sort()
      .map((app) => ({
        app,
        role: display(registry.operations[app]!.busOwner),
      })),
    obligations: {
      activeHolds: listHolds(store, { role, states: ["active"] }, layout).length,
      handoffs: handoffs.length,
      openMessages: store.index
        .rows("messages")
        .filter(
          (row) =>
            row.to_role === role && ["sent", "delivered", "retained"].includes(String(row.state)),
        ).length,
      openWork: store.index
        .rows("work")
        .filter((row) => row.owner === role && row.finished_at == null).length,
      pendingQuestions: store.index
        .rows("questions")
        .filter((row) => row.role === role && row.state === "pending").length,
      role: display(role),
      wakeGuard: questionHoldGuard(store, role, null, layout).status,
    },
    projectionDigest: store.index.replayDigest(),
    review,
  };
}

export function mappingArtifact(
  request: MappingRequest,
  evidenceSha256: string,
  surviving: { readonly storedRole: string; readonly publicRole: string },
  audit: ReturnType<typeof mappingAudit>,
) {
  const { directory, mode } = request;
  const plan = {
    audit,
    canApply: false,
    consumer: "restored-audit",
    evidenceSha256,
    fence: surviving,
    kind: "prepared-role-mapping",
    mapping: { publicRole: surviving.publicRole, storedRole: surviving.storedRole },
    schema: 1,
  };
  const bytes = Buffer.from(`${canonicalJson(plan)}\n`);
  const mappingSha256 = sha256(bytes);
  if (request.mode === "check") {
    ensure(request.expected === mappingSha256, "mapping-pin-mismatch");
  }
  ensure(
    realpathSync(directory) === directory && lstatSync(directory).isDirectory(),
    "mapping-directory-invalid",
  );
  return withLock(
    directory,
    () => {
      const path = join(directory, FILE);
      const files = readdirSync(directory);
      ensure(
        files.every(
          (name) => name === FILE || /^\.role-mapping\.json\.\d+\.[a-f0-9]{12}\.tmp$/.test(name),
        ),
        "mapping-directory-invalid",
      );
      const exists = files.includes(FILE);
      if (!exists) {
        ensure(mode === "prepare", "mapping-missing");
        writeDurable(path, bytes);
      }
      const stat = lstatSync(path);
      ensure(
        stat.isFile() && stat.nlink === 1 && readFileSync(path).equals(bytes),
        "mapping-conflict",
      );
      // An earlier prepare may have stopped after rename but before the directory sync.
      if (exists && mode === "prepare") {
        fsyncDirectory(directory);
      }
      return { audit, mappingSha256, mode };
    },
    { readOnly: true, shared: mode === "check", timeoutSeconds: 5 },
  );
}
