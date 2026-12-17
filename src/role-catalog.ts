import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import type { Harness, RoleContract, ToolSelection } from "./types.ts";

type Json = Record<string, unknown>;

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !/[\r\n]/.test(value);
const record = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const optionalText = (value: unknown) => value === undefined || text(value);
const optionalTexts = (value: unknown) => value === undefined || texts(value);

interface WorkflowStep {
  stage: string;
  owner: string;
  evidence: string;
}

interface Reference {
  label: string;
  path: string;
}

/** A validated role catalog. */
export interface Catalog {
  schema: 1;
  roles: Record<string, Json>;
  roleTypes: Record<string, string>;
  tools: Record<string, Json>;
  protocol: string[];
  workflow: WorkflowStep[];
  references: Reference[];
}

function relativeReference(path: unknown): boolean {
  if (!text(path) || !/^[\w.-]+(?:\/[\w.-]+)*(?:#[\w.-]+)?$/.test(path)) {
    return false;
  }
  return (path.split("#")[0] ?? "").split("/").every((part) => part !== "." && part !== "..");
}

function toolSelection(contract: Json, tools: Json, type: string): ToolSelection {
  const { tools: selection = {} } = contract;
  if (
    !record(selection) ||
    !optionalTexts(selection.required) ||
    !optionalTexts(selection.whenNeeded)
  ) {
    throw new Error(`Invalid tool selection: ${type}`);
  }
  const required = (selection.required ?? []) as string[];
  const whenNeeded = (selection.whenNeeded ?? []) as string[];
  const desired = [...required, ...whenNeeded];
  if (new Set(desired).size !== desired.length || desired.some((id) => !Object.hasOwn(tools, id))) {
    throw new Error(`Unknown or repeated tool: ${type}`);
  }
  return { required, whenNeeded };
}

function validate(catalog: unknown): Catalog {
  if (!record(catalog) || catalog.schema !== 1) {
    throw new Error("Invalid role catalog schema");
  }

  const {
    protocol = [],
    references = [],
    roleTypes = {},
    roles = {},
    tools = {},
    workflow = [],
  } = catalog;
  if (!record(roles) || !record(tools) || !record(roleTypes) || !texts(protocol)) {
    throw new Error("Invalid role catalog");
  }
  if (
    !Array.isArray(workflow) ||
    !workflow.every(
      (step: unknown) => record(step) && [step.stage, step.owner, step.evidence].every(text),
    )
  ) {
    throw new Error("Invalid role workflow");
  }
  if (
    !Array.isArray(references) ||
    !references.every(
      (ref: unknown) => record(ref) && text(ref.label) && relativeReference(ref.path),
    )
  ) {
    throw new Error("References must use relative workspace paths");
  }

  for (const [id, tool] of Object.entries(tools)) {
    if (!text(id) || !record(tool) || !text(tool.description)) {
      throw new Error(`Invalid tool capability: ${id}`);
    }
  }
  for (const [type, contract] of Object.entries(roles)) {
    if (
      !text(type) ||
      !record(contract) ||
      ![contract.name, contract.purpose, contract.scope].every(optionalText) ||
      ![contract.owns, contract.boundaries, contract.handoffs].every(optionalTexts)
    ) {
      throw new Error(`Invalid role contract: ${type}`);
    }
    toolSelection(contract, tools, type);
  }
  for (const [role, type] of Object.entries(roleTypes)) {
    if (!text(role) || !text(type) || !Object.hasOwn(roles, type)) {
      throw new Error(`Unknown role type for ${role}`);
    }
  }

  return {
    protocol,
    references: references as Reference[],
    roles: roles as Record<string, Json>,
    roleTypes: roleTypes as Record<string, string>,
    schema: 1,
    tools: tools as Record<string, Json>,
    workflow: workflow as WorkflowStep[],
  };
}

export function loadCatalog(root: string): Catalog {
  const file = resolve(root, "roles.json");
  let source;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return validate({ schema: 1 });
    }
    throw error;
  }
  return validate(JSON.parse(source));
}

function requireRole(role: unknown): string {
  if (!text(role)) {
    throw new Error("Role is required");
  }
  return role;
}

/** Describe one exact registered role supplied by the caller. */
export function roleContract(catalog: unknown, role: string): RoleContract {
  requireRole(role);
  return contractFor(validate(catalog), role);
}

function contractFor({ roleTypes, roles, tools }: Catalog, role: string): RoleContract {
  const type = Object.hasOwn(roles, role)
    ? role
    : Object.hasOwn(roleTypes, role)
      ? (roleTypes[role] ?? role)
      : role;
  const contract: Json = Object.hasOwn(roles, type) ? (roles[type] ?? {}) : {};
  return {
    ...contract,
    boundaries: (contract.boundaries ?? []) as string[],
    handoffs: (contract.handoffs ?? []) as string[],
    name: (contract.name ?? role) as string,
    owns: (contract.owns ?? []) as string[],
    role,
    tools: toolSelection(contract, tools, type),
    type,
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (!record(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function catalogHash(catalog: unknown): string {
  return digestCatalog(validate(catalog));
}

function digestCatalog(catalog: Catalog): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(catalog)))
    .digest("hex");
}

interface ToolObservation {
  id: string;
  status: string;
  required: boolean;
  reason?: string | undefined;
  version?: string | undefined;
}

/** The explicit startup context a brief is rendered from. */
export interface BriefContext {
  root: string;
  role: string;
  harness: Harness;
  id: string;
  cwd: string;
  worktree: string;
  checkpoint: string;
  registryRevision: number;
  held: boolean;
  contacts?: { role: string }[];
  tools?: ToolObservation[];
}

function requireContext(context: unknown): asserts context is BriefContext {
  if (
    !record(context) ||
    !["root", "role", "harness", "id", "cwd", "worktree", "checkpoint"].every((key) =>
      text(context[key]),
    ) ||
    !["claude", "codex"].includes(context.harness as string) ||
    typeof context.registryRevision !== "number" ||
    !Number.isSafeInteger(context.registryRevision) ||
    context.registryRevision < 0 ||
    typeof context.held !== "boolean"
  ) {
    throw new Error("Complete explicit startup context is required");
  }
}

function observedTools(catalog: Catalog, tools: unknown): string[] {
  if (
    !Array.isArray(tools) ||
    !tools.every(
      (tool: unknown) =>
        record(tool) &&
        Object.hasOwn(catalog.tools, tool.id as string) &&
        ["available", "missing", "unavailable"].includes(tool.status as string) &&
        typeof tool.required === "boolean" &&
        optionalText(tool.reason) &&
        optionalText(tool.version),
    )
  ) {
    throw new Error("Invalid tool observations");
  }
  return (tools as ToolObservation[]).map(
    ({ id, reason, status, version }) =>
      `Observed tool ${id} is ${status}${version ? ` (${version})` : ""}.${reason ? ` ${reason}` : ""}`,
  );
}

/** Render orientation from the caller's role list readback without probing native state. */
export function renderBrief(input: unknown, context: unknown): string {
  requireContext(context);
  const catalog = validate(input);
  const contract = contractFor(catalog, requireRole(context.role));
  const contacts: unknown = context.contacts ?? [];
  if (
    !Array.isArray(contacts) ||
    !contacts.every((contact: unknown) => record(contact) && text(contact.role))
  ) {
    throw new Error("Invalid role contacts");
  }
  const observations = observedTools(catalog, context.tools ?? []);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const ck = resolve(context.root, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  const workspacePath = (path: string) => {
    const fromRoot = relative(context.root, path);
    return fromRoot && !fromRoot.startsWith("..") ? fromRoot : path;
  };
  const rules = [
    ...contract.owns.map((line) => `- Owns ${line}`),
    ...contract.boundaries.map((line) => `- Boundary. ${line}`),
    ...contract.handoffs.map((line) => `- Handoff. ${line}`),
    ...catalog.protocol.map((line) => `- ${line}`),
    ...catalog.workflow.map((step) => `- ${step.stage}. ${step.owner}. ${step.evidence}`),
  ];

  return [
    `Role ${context.role} on ${context.harness}. Conversation ${context.id}. ` +
      `Registry revision ${context.registryRevision}.`,
    `Use COORDINATION_KIT_ROOT=${quote(context.root)} node ${quote(ck)}`,
    `Checkpoint ${workspacePath(context.checkpoint)}.`,
    `Native directory ${context.cwd}. Role worktree ${context.worktree}.`,
    context.held ? "Preserve the handoff hold." : "No handoff hold asserted by startup.",
    "Follow the registered scope and preserve active holds and pending decisions.",
    ...(contract.purpose ? [contract.purpose] : []),
    ...rules,
    ...(contacts.length
      ? [
          `Registered contacts include ${(contacts as { role: string }[])
            .map(({ role }) => role)
            .join(", ")}.`,
        ]
      : []),
    ...observations,
    ...catalog.references.map(({ label, path }) => `- [${label}](${path})`),
    `Catalog digest ${digestCatalog(catalog).slice(0, 16)}.`,
    "",
  ].join("\n");
}
