// Read-only impact inventory. A successful scan never authorizes a cutover.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { readRoleRoute, routeRecipient } from "../adapters/shared/route.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../core/cli/io.ts";
import { loadReportsConfig } from "../core/configuration/delivery.ts";
import {
  appLayout,
  appRoleKeys,
  type Layout,
  loadLayout,
  ROLE_KEY_PATTERN,
  roleKeys,
} from "../core/configuration/layout.ts";
import { readRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import { type Json, StoreError } from "../store/types.ts";
import { parseOptions } from "./args.ts";

export const RENAME_OPTIONS = { "dry-run": { type: "boolean" } } as const;

// Match structured role fields only. Free text, bodies and evidence paths are opaque.
const ROLE_FIELDS: Record<string, string[]> = {
  compaction_policies: ["issuer"],
  decisions: ["role", "by"],
  handoff_roles: ["role"],
  holds: ["role"],
  messages: ["from_role", "to_role"],
  policy_holds: ["issuer"],
  questions: ["role"],
  requests: ["owner", "required_owner"],
  review_briefs: ["recipient"],
  review_retention_routes: ["owner"],
  sessions: ["role"],
  wake_state: ["role"],
  wakes: ["role"],
  work: ["owner"],
  work_evidence: ["actor"],
  work_retained: ["owner"],
};

const ROLE_KEYS = new Set([
  "actor",
  "blockOwner",
  "by",
  "issuer",
  "owner",
  "ownerRole",
  "parentRole",
  "recipient",
  "requiredOwner",
  "role",
  "sender",
]);

// Review snapshots contain nested arrays (wake plans, decisions, handoffs and retention).
// Count each event once even if several structured fields name the same role.
function mentionsRole(role: string, value: Json, key = ""): boolean {
  if (typeof value === "string") {
    return (ROLE_KEYS.has(key) && value === role) || (key === "scope" && value === `role:${role}`);
  }
  if (Array.isArray(value)) {
    return value.some((item: Json) => mentionsRole(role, item, key === "roles" ? "role" : key));
  }
  return (
    value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([field, child]) =>
        (key === "unread" && (field === "from" || field === "to") && child === role) ||
        mentionsRole(role, child, field),
    )
  );
}

function references(store: Store, role: string) {
  const counts: Record<string, number> = {};
  for (const [table, fields] of Object.entries(ROLE_FIELDS)) {
    const rows = store.index.rows(table);
    for (const field of fields) {
      const count = rows.filter((row) => row[field] === role).length;
      if (count) {
        counts[`${table}.${field}`] = count;
      }
    }
  }
  const events = store.events();
  const actors = events.filter((event) => event.actor.role === role).length;
  if (actors) {
    counts["events.actor"] = actors;
  }
  // A cleared block or reassigned retention owner may no longer occur in a projection.
  const mentions = events.filter(
    ({ kind, payload }) =>
      mentionsRole(role, payload) ||
      (kind.startsWith("msg.") && (payload.from === role || payload.to === role)),
  ).length;
  if (mentions) {
    counts["events.roleReferences"] = mentions;
  }
  return counts;
}

function routing(layout: Layout) {
  const route = readRoleRoute(layout);
  const review = route === null ? null : { ...route, recipient: routeRecipient(layout, route) };
  const reports = Object.keys(layout.config.apps).map((app) => {
    try {
      const { recipient, workerParents } = loadReportsConfig(
        appLayout(layout, app).configFile,
      ).reports;
      return { app, recipient, workerParents };
    } catch {
      return { app, recipient: null, workerParents: [] as string[] };
    }
  });
  return { reports, review };
}

function witness(store: Store) {
  return {
    head: store.verify().head,
    reduced: store.compactedEventSequences().size,
    reset: store.generationResetHead() !== undefined,
  };
}

function inspectJournal(env: NodeJS.ProcessEnv, layout: Layout, source: string, target: string) {
  const store = Store.readLayout({ env }, layout, "inspect");
  if (!store) {
    return null;
  }
  try {
    return {
      ...witness(store),
      sourceReferences: references(store, source),
      targetReferences: references(store, target),
    };
  } finally {
    store.close();
  }
}

function inventory(env: NodeJS.ProcessEnv, root: string, source: string, target: string) {
  const layout = loadLayout(root);
  const registry = readRegistry(layout);
  const routes = routing(layout);
  const blockers: string[] = [];
  const configured = roleKeys(layout.config);
  if (!Object.hasOwn(registry.roles, source)) {
    blockers.push("source-unregistered");
  }
  if (configured.includes(target)) {
    blockers.push("target-configured");
  }
  const roleInfo = (role: string) => ({
    apps: Object.keys(layout.config.apps).filter((id) =>
      appRoleKeys(layout.config, id).includes(role),
    ),
    busOwner: Object.keys(registry.operations).filter(
      (id) => registry.operations[id]?.busOwner === role,
    ),
    configured: configured.includes(role),
    handoffDirectory:
      lstatSync(join(layout.handoffsDir, role), { throwIfNoEntry: false }) !== undefined,
    registered: Object.hasOwn(registry.roles, role),
    reportRecipient: routes.reports
      .filter((entry) => entry.recipient === role)
      .map(({ app }) => app),
    reviewRecipient: routes.review?.recipient === role,
    reviewTarget: routes.review?.targets.includes(role) ?? false,
    role,
    transfers: registry.transfers.filter((transfer) => transfer.roles.includes(role)).length,
    workerParent: routes.reports
      .filter((entry) => entry.workerParents.includes(role))
      .map(({ app }) => app),
  });
  const from = roleInfo(source);
  const to = roleInfo(target);
  if (to.handoffDirectory || to.reportRecipient.length || to.workerParent.length) {
    blockers.push("target-referenced");
  }
  const unavailableReports = routes.reports
    .filter(({ recipient }) => recipient === null)
    .map(({ app }) => app);
  if (unavailableReports.length) {
    blockers.push("reports-unavailable");
  }
  let journal = null;
  try {
    journal = inspectJournal(env, layout, source, target);
    if (journal === null) {
      blockers.push("journal-absent");
    } else {
      if (Object.keys(journal.targetReferences).length) {
        blockers.push("target-history");
      }
      if (journal.reduced || journal.reset) {
        blockers.push("full-history-unverified");
      }
    }
    const current = loadLayout(root);
    if (
      !isDeepStrictEqual(layout, current) ||
      !isDeepStrictEqual(registry, readRegistry(current)) ||
      !isDeepStrictEqual(routes, routing(current)) ||
      !isDeepStrictEqual(from, roleInfo(source)) ||
      !isDeepStrictEqual(to, roleInfo(target))
    ) {
      blockers.push("workspace-changed");
    }
    // An incremental refresh cannot see a truncated tail or replacement at the same sequence.
    const fresh = Store.readLayout({ env }, current, "inspect");
    try {
      if (journal && fresh) {
        const { head, reduced, reset } = journal;
        if (!isDeepStrictEqual({ head, reduced, reset }, witness(fresh))) {
          blockers.push("journal-changed");
        }
      } else if (Boolean(journal) !== Boolean(fresh)) {
        blockers.push("journal-changed");
      }
    } finally {
      fresh?.close();
    }
  } catch (error) {
    if (!(error instanceof StoreError) || error.code !== "journal-prepared") {
      throw error;
    }
    blockers.push("journal-prepared");
  }
  return {
    blockers,
    canApply: false,
    dryRun: true,
    from,
    journal,
    registryRevision: registry.revision,
    review: routes.review,
    schema: 1,
    to,
    unavailableReports,
    unchecked: ["external-consumers", "work-files", "transport", "archives"],
  };
}

export const roleRename: Handler = (io, root, args) => {
  let source: string | undefined;
  let target: string | undefined;
  try {
    const parsed = parseOptions(RENAME_OPTIONS, args, 2);
    [source, target] = parsed.positionals;
    if (
      !parsed.values["dry-run"] ||
      !source ||
      !target ||
      source === target ||
      !ROLE_KEY_PATTERN.test(source) ||
      !ROLE_KEY_PATTERN.test(target)
    ) {
      throw new Error("invalid rename");
    }
  } catch {
    io.err("coordination-kit: usage: coordination-kit role rename FROM TO --dry-run\n");
    return EXIT_USAGE;
  }
  try {
    const result = inventory(io.env, root, source, target);
    io.out(`${JSON.stringify(result)}\n`);
    return result.blockers.length ? EXIT_INVALID : EXIT_OK;
  } catch {
    io.err(
      "coordination-kit: role rename preflight unavailable. Check layout, registry, route and journal.\n",
    );
    return EXIT_INVALID;
  }
};
