import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as coordination from "@andornaut/coordination-kit/build/shared";

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const launcherFiles = [
  "bin/workspace-kit.mjs",
  "scripts/delivery-adapter.mjs",
  "scripts/role-admission.mjs",
  "scripts/role-catalog.mjs",
  "scripts/role-tools.mjs",
  "scripts/session-plan.mjs",
  "scripts/sessions.mjs",
  "scripts/start.mjs",
  "scripts/workspace-settings.mjs",
];

export function coordinatorBuildSha256() {
  const hash = createHash("sha256");
  for (const file of launcherFiles) {
    const bytes = readFileSync(join(source, file));
    hash.update(`${file}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

export function coordinatorProfileSha256(root) {
  const hash = createHash("sha256");
  for (const file of ["workspace-kit.json", "roles.json"]) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      hash.update(`${file}\0absent\0`);
      continue;
    }
    if (!stat.isFile() || realpathSync(path) !== path)
      throw new Error(`Invalid workspace profile file: ${file}`);
    const bytes = readFileSync(path);
    hash.update(`${file}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

export async function withCoordinatorAdmission(root, run) {
  const path = join(
    root,
    ".coordination-kit",
    "workspace-kit-admission.json",
  );
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    const legacyPath = join(
      root,
      ".coordination-kit",
      "app-coordinator-admission.json",
    );
    if (lstatSync(legacyPath, { throwIfNoEntry: false })) {
      throw new Error(
        "Requalify the App Coordinator admission pin as workspace-kit-admission.json",
      );
    }
    return run(false);
  }
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path)
    throw new Error("Invalid Workspace Kit role admission pin file");

  const pin = JSON.parse(readFileSync(path, "utf8"));
  if (pin?.schema !== 1 || pin.buildSha256 !== coordinatorBuildSha256())
    throw new Error("Workspace Kit role admission build pin mismatch");
  if (pin.profileSha256 !== coordinatorProfileSha256(root))
    throw new Error(
      "Workspace Kit role admission workspace profile mismatch",
    );

  const admit = coordination.withRoleAdmissionV1;
  if (typeof admit !== "function")
    throw new Error(
      "Installed Coordination Kit does not support role admission",
    );

  return admit(
    {
      directory: pin.directory,
      epoch: pin.epoch,
      openSha256: pin.openSha256,
      buildSha256: pin.buildSha256,
      consumer: "appCoordinator",
    },
    () => run(true, pin),
  );
}

export function orientationNativeProvider(providerFor, recipient, env) {
  const callers = [
    { harness: "claude", conversation: env.CLAUDE_CODE_SESSION_ID },
    { harness: "codex", conversation: env.CODEX_THREAD_ID },
  ].filter(({ conversation }) => conversation);
  if (callers.length > 1)
    throw new Error("Ambiguous invoking orientation conversation");
  const caller = callers.length ? Object.freeze(callers[0]) : null;
  const provider = providerFor(recipient, caller);
  if (!provider) throw new Error("Missing native orientation custody");
  return {
    current() {
      const witness = provider.current();
      if (!caller) return { ...witness, caller: null };
      if (
        witness.caller?.harness !== caller.harness ||
        witness.caller.conversation !== caller.conversation
      )
        throw new Error(
          "Native orientation caller differs from the invoking conversation",
        );
      return witness;
    },
    ...(provider.connect ? { connect: provider.connect.bind(provider) } : {}),
  };
}

export async function withLauncherRegistry(root, owner, legacyRead, run) {
  return withCoordinatorAdmission(root, async (enrolled, pin) => {
    if (!enrolled) {
      if (owner)
        throw new Error("Selected launcher requires Workspace Kit admission");
      return run({ selected: false, read: legacyRead });
    }
    if (!owner?.provider || !owner.input || !owner.binding)
      throw new Error(
        "Selected launcher requires an in-process owner provider",
      );
    if (owner.input.cutover?.root !== root)
      throw new Error("Selected launcher owner workspace mismatch");
    const binding = Object.freeze({ ...owner.binding });
    for (const field of ["directory", "epoch", "openSha256"]) {
      if (binding[field] !== pin[field])
        throw new Error(`Selected launcher owner ${field} mismatch`);
    }
    const store = await import("@andornaut/coordination-kit/build/store");
    const read = store.readRoleSuccessorRegistryV1;
    if (typeof read !== "function")
      throw new Error(
        "Installed Coordination Kit lacks the selected registry reader",
      );
    const dispatch = (args, native) =>
      store.runRoleSuccessorV1(
        owner.provider,
        owner.input,
        binding,
        args,
        native,
      );
    return run({
      selected: true,
      read: (revision = null) =>
        read(owner.provider, owner.input, binding, revision),
      dispatch: (args) => dispatch(args),
      inbox: (role, peek) =>
        dispatch([
          "msg",
          "inbox",
          "--role",
          role,
          peek ? "--peek" : "--include-body",
        ]),
      sendOrientation: owner.nativeProvider
        ? async (slot, id, body) => {
            const native = orientationNativeProvider(
              owner.nativeProvider.bind(owner),
              slot,
              process.env,
            );
            const result = await dispatch(
              [
                "msg",
                "send",
                id,
                "--to",
                slot.role,
                "--body",
                body,
              ],
              native,
            );
            if (result.code !== 0)
              throw new Error("Admitted orientation send refused");
            return JSON.parse(result.stdout);
          }
        : undefined,
    });
  });
}

/** Collect or peek under the same owner admission as selected launch and delivery. */
export async function runSelectedInbox(
  root,
  owner,
  { role, peek = false },
  reply,
) {
  const workspace = realpathSync(root);
  if (!owner || typeof reply !== "function")
    throw new Error("Selected inbox requires an in-process owner and reply");
  return withLauncherRegistry(workspace, owner, null, async (access) => {
    const registry = await access.read();
    if (typeof role !== "string" || !Object.hasOwn(registry.roles, role))
      throw new Error("Selected inbox requires a registered public role");
    return reply(await access.inbox(role, peek));
  });
}

/** Dispatch read operations for app status and scheduled review. */
export async function runSelectedStatus(root, owner, argv, reply) {
  const workspace = realpathSync(root);
  const args = [...argv];
  if (!owner || typeof reply !== "function")
    throw new Error("Selected status requires an in-process owner and reply");
  const [command, subcommand] = args;
  const allowed =
    command === "status" ||
    (subcommand === "list" && (command === "question" || command === "hold")) ||
    (command === "review" && subcommand === "show") ||
    (command === "msg" && subcommand === "status");
  if (!allowed) throw new Error("Unsupported selected status or review read");
  return withLauncherRegistry(workspace, owner, null, async (access) =>
    reply(await access.dispatch(args)),
  );
}

/** Bind supported session and handoff operations to the selected owner. */
export async function runSelectedHandoff(root, owner, argv, reply) {
  const workspace = realpathSync(root);
  const args = [...argv];
  if (!owner || typeof reply !== "function")
    throw new Error("Selected handoff requires an in-process owner and reply");
  const [command, subcommand] = args;
  const allowed =
    (command === "session" && subcommand === "start") ||
    (command === "harness" && subcommand === "select") ||
    (command === "handoff" &&
      ["open", "ready", "state", "show", "active"].includes(subcommand));
  if (!allowed) throw new Error("Unsupported selected handoff operation");
  return withLauncherRegistry(workspace, owner, null, async (access) =>
    reply(await access.dispatch(args)),
  );
}
