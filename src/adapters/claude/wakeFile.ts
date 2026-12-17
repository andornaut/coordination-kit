// Per-role wake files. `<stateRoot>/wake/roles/<role>.json` (or `var/wake/roles/` without a
// configured state root) holds `{"schema":1,"seq":N,"role":ROLE,"count":C}` with a monotonic `seq`.
// A game role's file is `<game>/<role>.json` under that directory. A writer replaces it
// atomically; the Claude channel serving the role announces each increase once, whichever
// conversation the role is bound to. A wake carries no payload: the recipient pulls its messages.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { ROLE_KEY_PATTERN } from "../../core/address.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { stateRoot } from "../../core/configuration/stateRoot.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { readJsonIfExists, writeJsonDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";

interface Wake {
  readonly seq: number;
  readonly role: string;
  readonly count: number;
}

const KEYS = ["count", "role", "schema", "seq"];

/** The wake file of `role`: under the state root. */
export function wakeFilePath(layout: Layout, role: string, root?: string): string {
  if (!ROLE_KEY_PATTERN.test(role)) {
    throw new Error("wake needs a role name");
  }
  return join(root ?? stateRoot(layout), "wake", "roles", `${role}.json`);
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** The wake at `path`; "absent" when there is no file, "invalid" when it is torn or malformed. */
export function readWakeFile(path: string): Wake | "absent" | "invalid" {
  let value: unknown;
  try {
    value = readJsonIfExists(path);
  } catch {
    return "invalid";
  }
  if (value === undefined) {
    return "absent";
  }
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !== KEYS.join(",") ||
    value.schema !== 1 ||
    !positive(value.seq) ||
    !positive(value.count) ||
    typeof value.role !== "string" ||
    !ROLE_KEY_PATTERN.test(value.role)
  ) {
    return "invalid";
  }
  return { count: value.count, role: value.role, seq: value.seq };
}

/**
 * Record a wake for `role`: replace its wake file atomically with the next `seq`,
 * under a per-role lock. Returns the new seq. A torn or malformed file is refused, because its
 * seq is unknown.
 */
export function writeWakeFile(
  layout: Layout,
  wake: { readonly role: string; readonly count: number },
  root?: string,
  beforePublish?: () => void,
): number {
  if (!ROLE_KEY_PATTERN.test(wake.role) || !positive(wake.count)) {
    throw new Error("wake needs a role name and a positive message count");
  }
  const path = wakeFilePath(layout, wake.role, root);
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  return withLock(`${path.slice(0, -".json".length)}.lock`, () => {
    const current = readWakeFile(path);
    if (current === "invalid") {
      throw new Error(`wake file is unreadable: ${path}`);
    }
    const seq = (current === "absent" ? 0 : current.seq) + 1;
    if (beforePublish) {
      if (!Number.isSafeInteger(seq) || (current !== "absent" && current.role !== wake.role)) {
        throw new Error("invalid-channel-wake");
      }
      beforePublish();
    }
    writeJsonDurable(
      path,
      Object.fromEntries([
        ["schema", 1],
        ["seq", seq],
        ["role", wake.role],
        ["count", wake.count],
      ]),
    );
    return seq;
  });
}

/**
 * Fixed bytes per format. Codex receipts bind the exact text for each format, so a historical
 * claim keeps its format's text. `action-v2` drops the removed `--include-body` flag, and
 * `action-v3` drops `--role`: the inbox reads the session's own binding.
 */
export const WAKE_TEXT_FORMAT = "action-v3";
export type WakeTextFormat = "action-v1" | "action-v2" | "action-v3";
export const WAKE_TEXT_FORMATS: readonly WakeTextFormat[] = ["action-v1", "action-v2", "action-v3"];
export function wakeText(role: string, format: WakeTextFormat = WAKE_TEXT_FORMAT): string {
  const command =
    format === "action-v3"
      ? "coordination-kit msg inbox"
      : `coordination-kit msg inbox --role ${role}${format === "action-v1" ? " --include-body" : ""}`;
  return (
    `Coordination Kit notice. Collect your durable inbox with \`${command}\`. ` +
    "Act now on requests already within your authority. " +
    "Prompt the user only if an action requires their decision."
  );
}

/**
 * Polls one wake file and yields each seq increase once. A wake present when the channel starts
 * is announced once, because it may have been written while no channel was watching; a repeat is
 * harmless since a wake carries no payload. An absent file counts as seq 0. Several increases
 * between polls coalesce into one; a torn, malformed or unlocatable file is skipped until a later
 * poll; a lower seq is never announced.
 */
export class WakeWatcher {
  readonly #locate: () => string;
  #seen: number | undefined;

  constructor(locate: () => string) {
    this.#locate = locate;
  }

  poll(announce: (wake: Wake) => boolean = () => true): Wake | undefined {
    let wake: ReturnType<typeof readWakeFile>;
    try {
      wake = readWakeFile(this.#locate());
    } catch {
      return undefined;
    }
    if (wake === "invalid") {
      return undefined;
    }
    if (wake === "absent") {
      this.#seen ??= 0;
      return undefined;
    }
    if (this.#seen !== undefined && wake.seq <= this.#seen) {
      return undefined;
    }
    if (!announce(wake)) {
      return undefined;
    }
    this.#seen = wake.seq;
    return wake;
  }
}
