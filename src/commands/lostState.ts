// The state that a workspace had and lost, for `check` and `status`. A fresh clone has none either,
// so each finding needs a sign that this folder was in use: the store has starts of sessions, whose
// registry then existed, or `init`, `project add` or a move prepared this folder, each of which leaves a
// lock in the state folder and a line in the exclude file outside it. The record of the workspace is no
// sign: the first command in a fresh clone writes it.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { Problem } from "../core/cli/io.ts";
import { type Layout, STATE_DIR_NAME } from "../core/configuration/layout.ts";
import { readRegistry } from "../registry/store.ts";
import { Store, storePath } from "../store/db.ts";
import { INIT_LOCK } from "./setup/scaffold.ts";

const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** What `read` says; false when it cannot tell, which another check reports. */
function holds(read: () => boolean): boolean {
  try {
    return read();
  } catch {
    return false;
  }
}

function storeHasSessions(layout: Layout): boolean {
  const store = Store.readLayout(layout);
  try {
    return store !== null && store.index.rows("sessions").length > 0;
  } finally {
    store?.close();
  }
}

/** Whether `init`, `project add` or a move wrote its line to the exclude file of this folder. */
const wasInitialized = ({ root }: Layout): boolean =>
  holds(() =>
    readFileSync(join(realpathSync(root), ".git", "info", "exclude"), "utf8")
      .split(/\r?\n/u)
      .includes("/.worktrees/"),
  );

/** The problem of the workspace whose sessions or messages are gone, or none. */
export function lostState(layout: Layout): Problem[] {
  if (exists(layout.registryFile)) {
    // A join records in both, so sessions without a store had one.
    return exists(storePath(layout)) || !holds(() => readRegistry(layout).sessions.length > 0)
      ? []
      : [
          {
            code: "state-missing",
            message:
              "it is missing, and the workspace has sessions, so its messages, questions and work " +
              "records are gone: restore it from a backup; the next message begins without them",
            subject: `${STATE_DIR_NAME}/coordination`,
          },
        ];
  }
  if (holds(() => storeHasSessions(layout))) {
    return [
      {
        code: "state-missing",
        message:
          "it is missing, and the workspace had sessions: restore it from a backup, " +
          "or add them again with session join ADDRESS or session start --harness HARNESS",
        subject: `${STATE_DIR_NAME}/registry.json`,
      },
    ];
  }
  const locks = [join(layout.varDir, INIT_LOCK), layout.registryLock];
  return !locks.some(exists) && wasInitialized(layout)
    ? [
        {
          code: "state-missing",
          message:
            "its content is missing, although this workspace was set up here, so its sessions, " +
            "messages and questions are gone: " +
            "restore it from a backup, or run init to begin without them",
          subject: STATE_DIR_NAME,
        },
      ]
    : [];
}
