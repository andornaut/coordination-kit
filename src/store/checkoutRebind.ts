// One pre-selection move. The owner keeps the independent drain across calls and the rename.
import { lstatSync, readdirSync, readlinkSync, realpathSync, renameSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { validateRoleRoute } from "../adapters/shared/route.ts";
import {
  activeBytes,
  bindingFiles,
  checkoutIdentity,
  directoryId,
  fileDigest,
  regularBytes,
} from "../core/configuration/checkoutBinding.ts";
import { appLayout, type Layout, loadLayout } from "../core/configuration/layout.ts";
import { configuredStateRoot, stateRoot } from "../core/configuration/stateRoot.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { fsyncDirectory, tempPrefix, writeDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import { withClosedAdmission } from "../core/files/roleAdmission.ts";
import { localGit } from "../core/git.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { READ_ONLY_CLOCK, Store } from "./db.ts";
import { canonicalJson, sha256 } from "./eventCodec.ts";
import { checkoutOrigin } from "./files/authority.ts";
import {
  activeSelection,
  digest,
  generation,
  journalFor,
  readRegular,
} from "./files/compaction/generationSource.ts";
import { withCheckoutJournal } from "./files/journal.ts";
import type { CutoverLease } from "./roleCutover.ts";
import { type PinnedEvidence, pinnedEvidence, readback } from "./roleEvidence.ts";
import { ensure, StoreError } from "./types.ts";

export interface CheckoutRebindRequestV1 {
  readonly schema: 1;
  readonly from: string;
  readonly to: string;
  readonly directory: string;
  readonly stateRoot: string;
  readonly approval: PinnedEvidence;
}

export type CheckoutRebindOperationV1 =
  | { readonly kind: "prepare" }
  | { readonly kind: "verify" | "activate" | "cancel"; readonly preparedSha256: string };

export interface CheckoutRebindProviderV1 {
  current(): {
    readonly schema: 1;
    readonly epoch: string;
    readonly admissionSha256: string;
    readonly approvalSha256: string;
    readonly consumers: ReturnType<CutoverLease["current"]>["consumers"];
    readonly externalEffects: "drained";
    readonly nativeCustody: "drained";
    readonly writers: "excluded";
    readonly inFlight: 0;
    readonly unknowns: readonly string[];
  };
}

function outside(base: string, path: string) {
  const name = relative(base, path);
  return name === ".." || name.startsWith("../");
}

function location(from: string, to: string) {
  const source = lstatSync(from, { throwIfNoEntry: false });
  const target = lstatSync(to, { throwIfNoEntry: false });
  ensure(Boolean(source) !== Boolean(target), "rebind-location");
  const root = source ? from : to;
  directoryId(root);
  ensure(lstatSync(root).dev === lstatSync(dirname(to)).dev, "rebind-filesystem");
  return root;
}

// Only a missing checkpoint leaf can use a direct, checkout-local directory alias.
function checkpointAlias(root: string, path: string) {
  const alias = dirname(path);
  const link = lstatSync(alias, { bigint: true, throwIfNoEntry: false });
  if (!link?.isSymbolicLink()) {
    return undefined;
  }
  const parent = dirname(alias);
  const parentId = directoryId(parent);
  const raw = readlinkSync(alias, { encoding: "buffer" });
  const target = raw.toString("utf8");
  const destination = resolve(parent, target);
  ensure(
    raw.equals(Buffer.from(target)) &&
      !isAbsolute(target) &&
      !outside(root, destination) &&
      relative(parent, destination) === target,
    "rebind-checkpoint-alias",
  );
  const id = directoryId(destination);
  ensure(
    realpathSync(alias) === destination && !lstatSync(path, { throwIfNoEntry: false }),
    "rebind-checkpoint",
  );
  return {
    address: relative(root, path),
    alias: relative(root, alias),
    destination: relative(root, destination),
    id,
    linkId: [link.dev, link.ino, link.ctimeNs].join(":"),
    missing: relative(alias, path),
    parentId,
    target,
  };
}

// A checkout-relative directory moves with the checkout. External references may not shift.
function addresses(layout: Layout, registry: Registry, from: string, to: string) {
  const { config, root } = layout;
  const paths = [
    registry.host.root,
    ...Object.values(registry.roles).map((role) => role.worktree),
    ...Object.values(config.kits).map((kit) => kit.path),
    ...Object.values(config.apps).map((app) => app.path),
    ...Object.keys(config.apps).map((id) => relative(root, appLayout(layout, id).busDir)),
    relative(root, layout.handoffsDir),
  ];
  const checkpoints = [
    ...Object.values(registry.roles).flatMap((role) =>
      role.activation?.checkpoint === undefined ? [] : [role.activation.checkpoint],
    ),
    ...registry.transfers.map((entry) => entry.checkpoint),
  ];
  return [...paths, ...checkpoints].map((name, index) => {
    const path = resolve(root, name);
    const local = !outside(root, path);
    if (local) {
      ensure(
        relative(from, resolve(from, name)) === relative(to, resolve(to, name)),
        "rebind-local-path",
      );
    } else {
      ensure(
        resolve(from, name) === resolve(to, name) && outside(from, path) && outside(to, path),
        "rebind-external-path",
      );
    }
    const checkpoint = index >= paths.length;
    if (checkpoint && local) {
      const alias = checkpointAlias(root, path);
      if (alias) {
        ensure(name === alias.address, "rebind-checkpoint-alias");
        return alias;
      }
    }
    let parent = path;
    while (!lstatSync(parent, { throwIfNoEntry: false })) {
      parent = dirname(parent);
    }
    const stat = lstatSync(parent, { bigint: true });
    if (checkpoint && parent === path) {
      ensure(
        stat.isFile() && stat.nlink === 1n && realpathSync(path) === path,
        "rebind-checkpoint",
      );
      return {
        address: local ? relative(root, path) : path,
        id: [stat.dev, stat.ino].join(":"),
        missing: "",
      };
    }
    const id = directoryId(parent);
    return { address: local ? relative(root, path) : path, id, missing: relative(parent, path) };
  });
}

function singleCheckout(root: string) {
  const linked = join(root, ".git", "worktrees");
  if (lstatSync(linked, { throwIfNoEntry: false })) {
    directoryId(linked);
    ensure(!readdirSync(linked).length, "rebind-linked-worktrees");
  }
  return localGit({})(root, ["rev-parse", "--verify", "HEAD"]).trim();
}

// Only retrying the exact write can complete an interrupted exclusive link.
function publish(file: string, bytes: Buffer, confirm: () => void) {
  const dir = dirname(file);
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) {
    writeDurable(file, bytes, {
      exclusive: true,
      onStage(stage) {
        if (stage === "synced") {
          confirm();
        }
      },
    });
  } else {
    ensure(existing.isFile(), "rebind-file");
    confirm();
  }
  const prefix = tempPrefix(file);
  const temps =
    existing?.nlink === 2
      ? readdirSync(dir)
          .filter(
            (name) =>
              name.startsWith(prefix) && /^\d+\.[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length)),
          )
          .map((name) => join(dir, name))
      : [];
  readback(file, bytes, temps, true, "rebind-evidence");
  fsyncDirectory(dir);
}

function transition(
  files: ReturnType<typeof bindingFiles>,
  request: CheckoutRebindRequestV1,
  root: string,
  approvalDigest: string,
  evidence: () => Buffer,
  op: CheckoutRebindOperationV1,
) {
  const { from, stateRoot: external, to } = request;
  const bytes = evidence();
  const preparedSha256 = sha256(bytes);
  const cancelled = `${files.prepared}.${approvalDigest}.cancelled`;
  ensure(op.kind === "prepare" || op.preparedSha256 === preparedSha256, "rebind-pin");
  const confirm = () => ensure(bytes.equals(evidence()), "rebind-changed");
  function pending() {
    ensure(regularBytes(files.prepared)?.equals(bytes), "rebind-evidence");
  }
  function syncRename() {
    for (const parent of new Set([dirname(from), dirname(to)])) {
      fsyncDirectory(parent);
    }
  }
  if (op.kind === "cancel") {
    ensure(!regularBytes(files.active), "rebind-forward-only");
    if (!regularBytes(cancelled)) {
      syncRename();
      confirm();
      pending();
      ensure(!regularBytes(cancelled) && !regularBytes(files.active), "rebind-conflict");
      renameSync(files.prepared, cancelled);
    }
    fsyncDirectory(external);
    confirm();
    ensure(
      !regularBytes(files.prepared) && regularBytes(cancelled)?.equals(bytes),
      "rebind-cancel",
    );
    return { phase: "cancelled" as const, preparedSha256 };
  }
  ensure(!regularBytes(cancelled), "rebind-cancelled");
  if (root === from) {
    ensure(!regularBytes(files.active), "rebind-forward-only");
  }
  if (op.kind === "prepare") {
    publish(files.prepared, bytes, confirm);
  }
  pending();
  const active = activeBytes(preparedSha256);
  if (op.kind === "activate") {
    syncRename();
    publish(files.active, active, () => {
      confirm();
      pending();
    });
  }
  confirm();
  pending();
  const receipt = regularBytes(files.active);
  ensure(!receipt || (root === to && receipt.equals(active)), "rebind-conflict");
  ensure(op.kind !== "activate" || receipt, "rebind-incomplete");
  return { phase: receipt ? ("active" as const) : ("prepared" as const), preparedSha256 };
}

export async function runCheckoutRebindV1(
  provider: CheckoutRebindProviderV1,
  request: CheckoutRebindRequestV1,
  operation: CheckoutRebindOperationV1,
) {
  const input = structuredClone(request);
  const { approval, directory, from, schema, stateRoot: external, to } = input;
  const op = structuredClone(operation);
  ensure(
    schema === 1 &&
      equal(request, { approval, directory, from, schema, stateRoot: external, to }) &&
      equal(approval, { expected: approval.expected, file: approval.file }) &&
      (op.kind === "prepare"
        ? equal(op, { kind: "prepare" })
        : (op.kind === "verify" || op.kind === "activate" || op.kind === "cancel") &&
          equal(op, { kind: op.kind, preparedSha256: op.preparedSha256 })),
    "rebind-schema",
  );
  for (const path of [from, to]) {
    ensure(
      resolve(path) === path &&
        realpathSync(dirname(path)) === dirname(path) &&
        [external, directory].every((other) => outside(path, other) && outside(other, path)),
      "rebind-path",
    );
  }
  ensure(outside(from, to) && outside(to, from), "rebind-path");
  directoryId(external);
  return withClosedAdmission(directory, async (check) => {
    const held = check();
    function guard() {
      const witness = provider.current();
      ensure(
        equal(check(), held) &&
          equal(witness, {
            ...held,
            approvalSha256: approval.expected,
            externalEffects: "drained",
            inFlight: 0,
            nativeCustody: "drained",
            schema: 1,
            unknowns: [],
            writers: "excluded",
          }),
        "rebind-custody",
      );
      return pinnedEvidence(from, to, "checkout-rebind", approval);
    }
    const approved = guard();
    const root = location(from, to);
    ensure(
      op.kind === "verify" || (op.kind === "activate" ? root === to : root === from),
      "rebind-phase",
    );
    const layout = loadLayout(root);
    ensure(
      layout.mode !== "standalone" &&
        configuredStateRoot(layout) === external &&
        equal(readRegular(join(layout.varDir, "work-protocol.json")), {
          schema: 2,
          stateRoot: external,
        }),
      "rebind-state",
    );
    const git = localGit({});
    const origin = checkoutOrigin(git, layout, from, join(external, "coordination.db"));
    const files = bindingFiles(layout, external, origin.receipt.id);
    git(root, ["check-ignore", "--quiet", "--", relative(root, files.active)]);
    const lock = fileDigest(layout.registryLock);
    return withLock(
      layout.registryLock,
      () => {
        const selection = activeSelection(origin.path);
        const previous = generation(origin.path, selection);
        const tail = journalFor(origin.path, previous);
        return withCheckoutJournal(tail.path, tail.baseline, (events) => {
          const store = Store.openFileProjection(READ_ONLY_CLOCK, origin.path, {
            ...(previous
              ? { checkpoint: { receipt: previous.selection, value: previous.checkpoint } }
              : {}),
            journal: {
              events: () => [...events],
              withWriter() {
                throw new StoreError("store-read-only");
              },
            },
            records: () => [],
          });
          const head = store.verify().head;
          const original = origin.receipt.head;
          ensure(
            !original.seq || store.eventAt(original.seq)?.hash === original.hash,
            "migration-file-origin-mismatch",
          );
          store.close();
          const registry = readRegistry(layout);
          const route = readRegular(layout.routeFile);
          if (route !== undefined) {
            validateRoleRoute(layout.config, route, layout.mode);
          }
          ensure(
            isRecord(approved) &&
              typeof approved.decision === "string" &&
              /^q-[a-z0-9-]{1,125}$/.test(approved.decision) &&
              typeof approved.evidenceSha256 === "string" &&
              /^(?!0{64}$)[a-f0-9]{64}$/.test(approved.evidenceSha256) &&
              equal(approved, {
                ...held,
                action: "approve-checkout-rebind",
                authorityDigest: digest(origin.receipt),
                authoritySha256: fileDigest(join(layout.varDir, "coordination-authority.json")),
                configDigest: digest(readRegular(layout.configFile)),
                decision: approved.decision,
                directory,
                evidenceSha256: approved.evidenceSha256,
                from,
                gitHead: singleCheckout(root),
                head,
                registryDigest: digest(registry),
                registryRevision: registry.revision,
                routeDigest: digest(route ?? null),
                schema: 1,
                selection: selection ?? null,
                sourceFenceSha256: fileDigest(join(origin.path, "source-fence.json")),
                stateRoot: external,
                to,
              }),
            "rebind-approval",
          );
          const { authoritySha256, gitHead, sourceFenceSha256 } = approved;
          function evidence() {
            ensure(
              equal(guard(), approved) &&
                location(from, to) === root &&
                equal(layout, loadLayout(root)) &&
                equal(registry, readRegistry(layout)) &&
                equal(selection, activeSelection(origin.path)) &&
                equal(route, readRegular(layout.routeFile)) &&
                fileDigest(layout.registryLock) === lock &&
                stateRoot(layout) === external &&
                singleCheckout(root) === gitHead,
              "rebind-changed",
            );
            const identity = checkoutIdentity(layout, external);
            ensure(
              identity.authoritySha256 === authoritySha256 &&
                identity.sourceFenceSha256 === sourceFenceSha256,
              "rebind-origin",
            );
            const record = {
              addresses: addresses(layout, registry, from, to),
              approvalSha256: approval.expected,
              configSha256: fileDigest(layout.configFile),
              from,
              identity,
              phase: "prepared",
              registrySha256: fileDigest(layout.registryFile),
              routeSha256: route === undefined ? null : fileDigest(layout.routeFile),
              schema: 1,
              stateRoot: external,
              to,
            };
            return Buffer.from(`${canonicalJson(record)}\n`);
          }
          return {
            ...held,
            ...transition(files, input, root, digest(approved), evidence, op),
            authorityDigest: digest(origin.receipt),
            head,
            registryRevision: registry.revision,
            root,
            schema: 1 as const,
          };
        });
      },
      { nonBlocking: true, readOnly: true },
    );
  });
}
