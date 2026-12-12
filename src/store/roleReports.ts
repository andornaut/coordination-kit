// Schema 2 review routes need an independently pinned extract, never a live app path.
import { type RoleRoute, routeRecipient } from "../adapters/shared/route.ts";
import { validateReportsConfig } from "../core/configuration/delivery.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import { resolveConversation } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { type PinnedEvidence, pinnedEvidence } from "./roleEvidence.ts";
import { ensure } from "./types.ts";

export function externalReview(
  layout: Layout,
  registry: Registry,
  origin: string,
  route: RoleRoute,
  evidenceSha256: string,
  input: PinnedEvidence,
  source: string,
  display: (key: string) => string,
) {
  const value = pinnedEvidence(layout.root, origin, "reports", input);
  ensure(
    isRecord(value) &&
      Object.keys(value).sort().join(",") === "evidenceSha256,host,kind,reports,schema" &&
      value.schema === 1 &&
      value.kind === "role-rename-reports" &&
      value.host === route.host &&
      value.evidenceSha256 === evidenceSha256,
    "reports-binding",
  );
  const { reports } = validateReportsConfig({ reports: value.reports, schema: 1 });
  ensure(reports.recipient === source, "reports-recipient-mismatch");
  const recipient = routeRecipient(layout, { ...route, recipient: reports.recipient, schema: 3 });
  const parents = new Set<string>();
  for (const parent of reports.workerParents) {
    ensure(Object.hasOwn(registry.roles, parent), "reports-parent-unregistered");
    const id = resolveConversation(registry, parent);
    ensure(isCanonicalUuid(id) && !parents.has(id), "reports-parent-ambiguous");
    parents.add(id);
  }
  return {
    host: route.host,
    recipient: display(recipient),
    reportsSha256: input.expected,
    scheduledTicks: reports.scheduledTicks,
    state: route.state,
    targets: route.targets.map(display),
    workerParents: reports.workerParents.map(display),
  };
}
