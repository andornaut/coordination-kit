// Read-only impact inventory. A successful scan never authorizes a cutover.
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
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
import { publicRoleName, resolvePublicRole } from "../registry/resolve.ts";
import { readRegistry, updateRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import { reservedRoutingRole } from "../store/files/records.ts";
import { roleReferences } from "../store/roleReferences.ts";
import { type RestoreInput, verifyRestoredRole } from "../store/roleRestore.ts";
import { StoreError } from "../store/types.ts";
import { parseOptions, refusalCode, systemClock } from "./args.ts";

export const RENAME_OPTIONS = {
  apply: { type: "boolean" },
  "carry-forward": { type: "string" },
  "check-mapping": { type: "string" },
  "dry-run": { type: "boolean" },
  evidence: { type: "string" },
  "expect-carry-forward": { type: "string" },
  "expect-evidence": { type: "string" },
  "expect-mapping": { type: "string" },
  "expect-reports": { type: "string" },
  "expect-revision": { type: "string" },
  "expect-supersession": { type: "string" },
  "inspect-transfer": { type: "string" },
  "prepare-mapping": { type: "string" },
  "reports-evidence": { type: "string" },
  supersession: { type: "string" },
  "verify-restored": { type: "string" },
} as const;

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
      sourceReferences: roleReferences(store, source),
      targetReferences: roleReferences(store, target),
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
  if (reservedRoutingRole(target)) {
    blockers.push("target-reserved");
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
  let restore: RestoreInput | undefined;
  let applyRevision: number | undefined;
  try {
    const parsed = parseOptions(RENAME_OPTIONS, args, 2);
    [source, target] = parsed.positionals;
    if (
      !source ||
      !target ||
      source === target ||
      !ROLE_KEY_PATTERN.test(source) ||
      !ROLE_KEY_PATTERN.test(target)
    ) {
      throw new Error("invalid rename");
    }
    const expectedRevision = parsed.values["expect-revision"];
    if (parsed.values.apply) {
      const revision = Number(expectedRevision);
      if (
        !expectedRevision ||
        !/^\d+$/.test(expectedRevision) ||
        !Number.isSafeInteger(revision) ||
        Object.keys(parsed.values).length !== 2
      ) {
        throw new Error("apply requires an exact registry revision");
      }
      applyRevision = revision;
    } else if (expectedRevision !== undefined) {
      throw new Error("an expected registry revision requires apply");
    } else if (parsed.values["dry-run"]) {
      if (Object.keys(parsed.values).length !== 1) {
        throw new Error("mixed modes");
      }
    } else {
      const { evidence, "expect-evidence": expected, "verify-restored": directory } = parsed.values;
      if (
        !directory?.trim() ||
        !evidence?.trim() ||
        !expected ||
        !/^[a-f0-9]{64}$/.test(expected)
      ) {
        throw new Error("missing evidence");
      }
      const {
        "carry-forward": carry,
        "check-mapping": check,
        "expect-carry-forward": carryPin,
        "expect-mapping": pin,
        "expect-reports": reportsPin,
        "expect-supersession": supersessionPin,
        "inspect-transfer": inspectTransfer,
        "prepare-mapping": prepare,
        "reports-evidence": reports,
        supersession,
      } = parsed.values;
      function pinned(file: string | undefined, pin: string | undefined) {
        if (file === undefined && pin === undefined) {
          return undefined;
        }
        if (!file?.trim() || (!prepare && !check) || !pin || !/^[a-f0-9]{64}$/.test(pin)) {
          throw new Error("invalid evidence pair");
        }
        return { expected: pin, file: resolve(io.cwd, file) };
      }
      const external = pinned(reports, reportsPin);
      const approval = pinned(supersession, supersessionPin);
      const carryForward = pinned(carry, carryPin);
      if (
        (approval && carryForward) ||
        (inspectTransfer !== undefined &&
          (!inspectTransfer.trim() || prepare !== undefined || check !== undefined)) ||
        (prepare !== undefined && (check !== undefined || !prepare.trim())) ||
        (check !== undefined && (!check.trim() || !pin || !/^[a-f0-9]{64}$/.test(pin))) ||
        (pin !== undefined && check === undefined)
      ) {
        throw new Error("invalid mapping mode");
      }
      restore = {
        ...(inspectTransfer ? { inspectTransfer } : {}),
        ...(external ? { reports: external } : {}),
        ...(approval ? { supersession: approval } : {}),
        ...(carryForward ? { carryForward } : {}),
        ...(prepare
          ? { mapping: { directory: resolve(io.cwd, prepare), mode: "prepare" as const } }
          : {}),
        ...(check && pin
          ? {
              mapping: { directory: resolve(io.cwd, check), expected: pin, mode: "check" as const },
            }
          : {}),
        directory: resolve(io.cwd, directory),
        evidence: resolve(io.cwd, evidence),
        expected,
      };
    }
  } catch {
    io.err(
      "coordination-kit: usage: coordination-kit role rename FROM TO " +
        "(--dry-run | --apply --expect-revision REVISION | " +
        "--verify-restored DIR --evidence FILE --expect-evidence SHA256)\n" +
        "See role rename --help for mapping preparation and verification.\n",
    );
    return EXIT_USAGE;
  }
  if (applyRevision !== undefined) {
    try {
      const layout = loadLayout(root);
      const from = source;
      const to = target;
      let storedRole = source;
      const registry = updateRegistry(systemClock, layout, applyRevision, (draft) => {
        storedRole = resolvePublicRole(draft, from);
        draft.roles[storedRole]!.publicName = to;
      });
      io.out(
        `${JSON.stringify({
          publicName: publicRoleName(registry, storedRole),
          revision: registry.revision,
          schema: 1,
          storedRole,
        })}\n`,
      );
      return EXIT_OK;
    } catch (error) {
      io.err(
        `coordination-kit: role rename apply: ${refusalCode(error, "registry-update-refused")}\n`,
      );
      return EXIT_INVALID;
    }
  }
  if (restore) {
    const result = verifyRestoredRole(restore, source, target);
    io.out(`${JSON.stringify(result)}\n`);
    return result.verified ? EXIT_OK : EXIT_INVALID;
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
