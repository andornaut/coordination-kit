import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const text = (value) =>
  typeof value === "string" && value.trim().length > 0 && !/[\r\n]/.test(value);
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const texts = (value) => Array.isArray(value) && value.every(text);
const optionalText = (value) => value === undefined || text(value);
const optionalTexts = (value) => value === undefined || texts(value);

function relativeReference(path) {
  if (!text(path) || !/^[\w.-]+(?:\/[\w.-]+)*(?:#[\w.-]+)?$/.test(path))
    return false;
  return path
    .split("#")[0]
    .split("/")
    .every((part) => part !== "." && part !== "..");
}

function toolSelection(contract, tools, type) {
  const { tools: selection = {} } = contract;
  if (
    !record(selection) ||
    !optionalTexts(selection.required) ||
    !optionalTexts(selection.whenNeeded)
  )
    throw new Error(`Invalid tool selection: ${type}`);
  const required = selection.required ?? [];
  const whenNeeded = selection.whenNeeded ?? [];
  const desired = [...required, ...whenNeeded];
  if (
    new Set(desired).size !== desired.length ||
    desired.some((id) => !Object.hasOwn(tools, id))
  )
    throw new Error(`Unknown or repeated tool: ${type}`);
  return { required, whenNeeded };
}

function validate(catalog) {
  if (!record(catalog) || catalog.schema !== 1)
    throw new Error("Invalid role catalog schema");

  const {
    roles = {},
    tools = {},
    roleTypes = {},
    protocol = [],
    workflow = [],
    references = [],
  } = catalog;
  if (
    !record(roles) ||
    !record(tools) ||
    !record(roleTypes) ||
    !texts(protocol)
  )
    throw new Error("Invalid role catalog");
  if (
    !Array.isArray(workflow) ||
    !workflow.every(
      (step) =>
        record(step) && [step.stage, step.owner, step.evidence].every(text),
    )
  )
    throw new Error("Invalid role workflow");
  if (
    !Array.isArray(references) ||
    !references.every(
      (ref) => record(ref) && text(ref.label) && relativeReference(ref.path),
    )
  )
    throw new Error("References must use relative workspace paths");

  for (const [id, tool] of Object.entries(tools))
    if (!text(id) || !record(tool) || !text(tool.description))
      throw new Error(`Invalid tool capability: ${id}`);
  for (const [type, contract] of Object.entries(roles)) {
    if (
      !text(type) ||
      !record(contract) ||
      ![contract.name, contract.purpose, contract.scope].every(optionalText) ||
      ![contract.owns, contract.boundaries, contract.handoffs].every(
        optionalTexts,
      )
    )
      throw new Error(`Invalid role contract: ${type}`);
    toolSelection(contract, tools, type);
  }
  for (const [role, type] of Object.entries(roleTypes))
    if (!text(role) || !text(type) || !Object.hasOwn(roles, type))
      throw new Error(`Unknown role type for ${role}`);

  return { schema: 1, roles, roleTypes, tools, protocol, workflow, references };
}

export function loadCatalog(root) {
  const file = resolve(root, "roles.json");
  let source;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return validate({ schema: 1 });
    throw error;
  }
  return validate(JSON.parse(source));
}

function requireRole(role) {
  if (!text(role)) throw new Error("Role is required");
  return role;
}

/** Describe one exact registered role supplied by the caller. */
export function roleContract(catalog, role) {
  requireRole(role);
  return contractFor(validate(catalog), role);
}

function contractFor({ roles, roleTypes, tools }, role) {
  const type = Object.hasOwn(roles, role)
    ? role
    : Object.hasOwn(roleTypes, role)
      ? roleTypes[role]
      : role;
  const contract = Object.hasOwn(roles, type) ? roles[type] : {};
  return {
    ...contract,
    role,
    type,
    name: contract.name ?? role,
    owns: contract.owns ?? [],
    boundaries: contract.boundaries ?? [],
    handoffs: contract.handoffs ?? [],
    tools: toolSelection(contract, tools, type),
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function catalogHash(catalog) {
  return digestCatalog(validate(catalog));
}

function digestCatalog(catalog) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(catalog)))
    .digest("hex");
}

function requireContext(context) {
  if (
    !record(context) ||
    ![
      "root",
      "role",
      "harness",
      "id",
      "cwd",
      "worktree",
      "checkpoint",
      "registryFile",
    ].every((key) => text(context[key])) ||
    !["claude", "codex"].includes(context.harness) ||
    !Number.isSafeInteger(context.registryRevision) ||
    context.registryRevision < 0 ||
    typeof context.held !== "boolean"
  )
    throw new Error("Complete explicit startup context is required");
}

function observedTools(catalog, tools) {
  if (
    !Array.isArray(tools) ||
    !tools.every(
      (tool) =>
        record(tool) &&
        Object.hasOwn(catalog.tools, tool.id) &&
        ["available", "missing", "unavailable"].includes(tool.status) &&
        typeof tool.required === "boolean" &&
        optionalText(tool.reason) &&
        optionalText(tool.version),
    )
  )
    throw new Error("Invalid tool observations");
  return tools.map(
    ({ id, status, version, reason }) =>
      `Observed tool ${id} is ${status}${version ? ` (${version})` : ""}.${reason ? ` ${reason}` : ""}`,
  );
}

/** Render orientation from the caller's registry readback without probing native state. */
export function renderBrief(input, context) {
  requireContext(context);
  const catalog = validate(input);
  const contract = contractFor(
    catalog,
    requireRole(context.roleKey ?? context.role),
  );
  const contacts = context.contacts ?? [];
  if (
    !Array.isArray(contacts) ||
    !contacts.every((contact) => record(contact) && text(contact.role))
  )
    throw new Error("Invalid role contacts");
  const observations = observedTools(catalog, context.tools ?? []);
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const ck = resolve(
    context.root,
    "node_modules/@andornaut/coordination-kit/dist/cli.js",
  );
  const workspacePath = (path) => {
    const fromRoot = relative(context.root, path);
    return fromRoot && !fromRoot.startsWith("..") ? fromRoot : path;
  };
  const rules = [
    ...contract.owns.map((line) => `- Owns ${line}`),
    ...contract.boundaries.map((line) => `- Boundary. ${line}`),
    ...contract.handoffs.map((line) => `- Handoff. ${line}`),
    ...catalog.protocol.map((line) => `- ${line}`),
    ...catalog.workflow.map(
      (step) => `- ${step.stage}. ${step.owner}. ${step.evidence}`,
    ),
  ];

  return [
    `Role ${context.role} on ${context.harness}. Conversation ${context.id}. Registry revision ${context.registryRevision}.`,
    `Use COORDINATION_KIT_ROOT=${quote(context.root)} node ${quote(ck)}`,
    `Registry ${workspacePath(context.registryFile)}. Checkpoint ${workspacePath(context.checkpoint)}.`,
    `Native directory ${context.cwd}. Role worktree ${context.worktree}.`,
    context.held
      ? "Preserve the handoff hold."
      : "No handoff hold asserted by startup.",
    "Follow the registered scope and preserve active holds and pending decisions.",
    ...(contract.purpose ? [contract.purpose] : []),
    ...rules,
    ...(contacts.length
      ? [
          `Registered contacts include ${contacts.map(({ role }) => role).join(", ")}.`,
        ]
      : []),
    ...observations,
    ...catalog.references.map(({ label, path }) => `- [${label}](${path})`),
    `Catalog digest ${digestCatalog(catalog).slice(0, 16)}.`,
    "",
  ].join("\n");
}
