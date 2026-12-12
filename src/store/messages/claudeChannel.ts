// The stream owner proves the session and exclusive channel. A status file alone is diagnostic.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { type LineWriter, serve } from "../../adapters/claude/channel.ts";
import { wakeNotification } from "../../adapters/claude/protocol.ts";
import { readWakeFile, wakeFilePath, wakeText } from "../../adapters/claude/wakeFile.ts";
import { readJsonIfExists, writeJsonDurable } from "../../core/files/durable.ts";
import { holdLock, LockBusy, type LockHandle, withLock } from "../../core/files/lock.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import type { StoreGeneration } from "../context.ts";
import { questionHoldGuard } from "../decisions/questions.ts";
import { sha256 } from "../eventCodec.ts";
import type { SelectedNative } from "../selectedNative.ts";
import { ensure } from "../types.ts";

export interface RoleClaudeStreamV1 {
  readonly input: NodeJS.ReadableStream;
  /** Return true only after the complete protocol line was written synchronously. */
  write(line: string): true;
}

function route(native: SelectedNative) {
  const { claude, epoch, openSha256, receiptRoot, recipient } = native;
  ensure(claude && receiptRoot && recipient?.harness === "claude", "claude-channel-proof");
  const root = join(receiptRoot, "wake", "claude", epoch, recipient.conversation);
  const directory = join(root, claude.channelId);
  const proof = {
    ...claude,
    conversation: recipient.conversation,
    epoch,
    openSha256,
    role: recipient.role,
    schema: 1,
  };
  return { directory, proof, ready: join(directory, "ready.lock"), root };
}

export function activeClaudeChannel(native: SelectedNative) {
  native.check();
  const channel = route(native);
  try {
    holdLock(channel.ready, { nonBlocking: true, readOnly: true }).release();
  } catch (error) {
    if (!(error instanceof LockBusy)) {
      throw error;
    }
    ensure(
      equal(readJsonIfExists(join(channel.directory, "ready.json")), channel.proof),
      "claude-channel-proof",
    );
    return channel;
  }
  throw new Error("claude-channel-inactive");
}

type Inspect = (run: (view: StoreGeneration) => void) => void;

export function serveSelectedClaude(
  native: SelectedNative,
  check: () => void,
  inspect: Inspect,
  stream: RoleClaudeStreamV1,
) {
  const { directory, proof, ready, root } = route(native);
  ensure(equal(native.caller, native.recipient), "claude-channel-caller");
  let file = "";
  inspect((view) => {
    file = wakeFilePath(view.layout, view.identity.storedRole(proof.role), directory);
  });
  mkdirSync(directory, { mode: 0o700, recursive: true });
  return withLock(
    join(root, "channel.lock"),
    async () => {
      let lock: LockHandle | undefined;
      let seen = 0;
      const write: LineWriter = (line) => {
        check();
        ensure(stream.write(line) === true, "claude-channel-output");
      };
      try {
        return await serve(
          {
            custody: {
              check,
              notify(output) {
                const wake = readWakeFile(file);
                if (wake === "absent") {
                  return;
                }
                ensure(wake !== "invalid" && wake.seq >= seen, "claude-wake-file");
                if (wake.seq === seen) {
                  return;
                }
                inspect((view) => {
                  const role = view.identity.storedRole(proof.role);
                  ensure(wake.role === role, "claude-wake-address");
                  const { store } = view;
                  const id = store.index.get("wake_state", [role])?.outstanding;
                  if (!isCanonicalUuid(id)) {
                    return;
                  }
                  const claim = store.event(`wake.claimed:${id}`);
                  const completion = store.event(`wake.completed:${id}`);
                  if (!completion || completion.payload.outcome !== "accepted") {
                    return;
                  }
                  ensure(
                    claim?.kind === "wake.claimed" &&
                      claim.payload.harness === "claude" &&
                      claim.payload.conversation === proof.conversation &&
                      claim.payload.role === role &&
                      claim.payload.channelId === proof.channelId &&
                      claim.payload.sessionHash === proof.sessionHash &&
                      claim.payload.count === wake.count &&
                      completion.kind === "wake.completed" &&
                      completion.payload.role === role &&
                      completion.payload.claudeSeq === wake.seq,
                    "claude-wake-proof",
                  );
                  if (questionHoldGuard(store, role, "claude", view.layout).status !== "clear") {
                    return;
                  }
                  const line = `${JSON.stringify(wakeNotification(wakeText(proof.role), wake.seq))}\n`;
                  const receipt = { ...proof, lineSha256: sha256(line), seq: wake.seq, wake: id };
                  const path = join(directory, `${id}.json`);
                  const existing = readJsonIfExists(path);
                  if (existing === undefined) {
                    view.publish(() =>
                      writeJsonDurable(
                        path,
                        { ...receipt, status: "publishing" },
                        { exclusive: true },
                      ),
                    );
                    view.publish(() => output(line));
                    view.publish(() => writeJsonDurable(path, { ...receipt, status: "written" }));
                  } else {
                    ensure(
                      equal(existing, { ...receipt, status: "written" }),
                      "claude-channel-unresolved",
                    );
                  }
                  seen = wake.seq;
                });
              },
              ready() {
                inspect((view) =>
                  view.publish(() => {
                    const marker = join(directory, "ready.json");
                    const existing = readJsonIfExists(marker);
                    if (existing === undefined) {
                      writeJsonDurable(marker, proof, { exclusive: true });
                    } else {
                      ensure(equal(existing, proof), "claude-channel-proof");
                    }
                    lock = holdLock(ready, { nonBlocking: true });
                  }),
                );
              },
            },
            pollMs: 5000,
          },
          stream.input,
          write,
        );
      } finally {
        lock?.release();
      }
    },
    { nonBlocking: true },
  );
}
