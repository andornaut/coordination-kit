// Only the restored audit consumes this version. No registry writer or sender reads this file.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { join, relative } from "node:path";

import { type RoleRoute, routeRecipient } from "../adapters/shared/route.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { fsyncDirectory, writeDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import type { Registry } from "../registry/schema.ts";
import type { Store } from "./db.ts";
import { listHolds, questionHoldGuard } from "./decisions/questions.ts";
import { canonicalJson, sha256 } from "./eventCodec.ts";
import type { PinnedEvidence } from "./roleEvidence.ts";
import { identityLookup } from "./roleIdentity.ts";
import { externalReview } from "./roleReports.ts";
import { openHandoffsFor } from "./sessions/handoffs.ts";
import { qualifyTransferDisposition } from "./transferSupersession.ts";
import { ensure, StoreError } from "./types.ts";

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
  reports: PinnedEvidence | undefined,
  disposition: { supersession?: PinnedEvidence; carryForward?: PinnedEvidence },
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
  ensure(!(disposition.supersession && disposition.carryForward), "transfer-disposition-conflict");
  const approval = disposition.supersession ?? disposition.carryForward;
  const qualified =
    approval &&
    qualifyTransferDisposition(
      layout,
      registry,
      store,
      origin,
      evidenceSha256,
      disposition.carryForward ? "carry-forward" : "supersession",
      approval,
      reports?.expected ?? null,
      role,
    );
  const handoffs = openHandoffsFor(store, role);
  if (
    handoffs.length ||
    registry.transfers.some(
      (entry, index) =>
        index !== qualified?.index &&
        entry.roles.includes(role) &&
        entry.phase !== "active-confirmed",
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
    ...(qualified
      ? disposition.carryForward
        ? { unresolvedTransfer: qualified }
        : { supersession: qualified }
      : {}),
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

// Exclusive publication links the synced temp before unlinking its temporary name.
// Only a prepare retry may finish that exact interrupted link pair.
function readback(path: string, bytes: Buffer, temps: readonly string[], prepare: boolean) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const sameFile = (name: string) => {
      const current = lstatSync(name);
      return current.isFile() && current.dev === stat.dev && current.ino === stat.ino;
    };
    const sibling = prepare && stat.nlink === 2 ? temps.find(sameFile) : undefined;
    ensure(
      stat.isFile() &&
        (stat.nlink === 1 || sibling) &&
        sameFile(path) &&
        stat.size === bytes.length &&
        readFileSync(fd).equals(bytes),
      "mapping-conflict",
    );
    if (sibling) {
      ensure(sameFile(sibling), "mapping-conflict");
      unlinkSync(sibling);
    }
    ensure(fstatSync(fd).nlink === 1 && sameFile(path), "mapping-conflict");
  } finally {
    closeSync(fd);
  }
}

export function mappingArtifact(
  request: MappingRequest,
  evidenceSha256: string,
  surviving: { readonly storedRole: string; readonly publicRole: string },
  audit: ReturnType<typeof mappingAudit>,
  confirm: () => void,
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
  const original = lstatSync(directory);
  ensure(
    realpathSync(directory) === directory && original.isDirectory(),
    "mapping-directory-invalid",
  );
  function checkDirectory() {
    const current = lstatSync(directory);
    ensure(
      realpathSync(directory) === directory &&
        original.dev === current.dev &&
        original.ino === current.ino,
      "mapping-directory-invalid",
    );
  }
  return withLock(
    directory,
    () => {
      checkDirectory();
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
        try {
          writeDurable(path, bytes, {
            exclusive: true,
            onStage(stage) {
              if (stage === "synced") {
                confirm();
                checkDirectory();
              }
            },
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new StoreError("mapping-conflict");
          }
          throw error;
        }
      } else {
        confirm();
      }
      checkDirectory();
      const temps = files.filter((name) => name !== FILE).map((name) => join(directory, name));
      readback(path, bytes, temps, mode === "prepare");
      // An earlier prepare may have stopped before the directory sync.
      if (exists && mode === "prepare") {
        fsyncDirectory(directory);
      }
      return { audit, mappingSha256, mode };
    },
    { readOnly: true, shared: mode === "check", timeoutSeconds: 5 },
  );
}
