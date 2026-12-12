// Schema 2 review routes need an independently pinned extract, never a live app path.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";

import { type RoleRoute, routeRecipient } from "../adapters/shared/route.ts";
import { validateReportsConfig } from "../core/configuration/delivery.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import { resolveConversation } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { sha256 } from "./eventCodec.ts";
import { ensure } from "./types.ts";

export interface ReportsEvidence {
  readonly file: string;
  readonly expected: string;
}

export function externalReview(
  layout: Layout,
  registry: Registry,
  origin: string,
  route: RoleRoute,
  evidenceSha256: string,
  input: ReportsEvidence,
  source: string,
  display: (key: string) => string,
) {
  const { expected, file } = input;
  for (const root of [layout.root, origin]) {
    ensure(relative(root, file).startsWith("../"), "reports-location");
  }
  ensure(realpathSync(file) === file, "reports-location");
  const stat = lstatSync(file);
  ensure(stat.isFile() && stat.nlink === 1, "reports-location");
  const bytes = readFileSync(file);
  ensure(sha256(bytes) === expected, "reports-digest");
  const value: unknown = JSON.parse(bytes.toString("utf8"));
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
    reportsSha256: expected,
    scheduledTicks: reports.scheduledTicks,
    state: route.state,
    targets: route.targets.map(display),
    workerParents: reports.workerParents.map(display),
  };
}
