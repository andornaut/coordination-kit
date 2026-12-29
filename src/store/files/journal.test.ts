import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { canonicalJson, eventHash } from "../eventCodec.ts";
import type { RecordedEvent } from "../recorded.ts";
import { GENESIS } from "../types.ts";
import { openFileJournal } from "./journal.ts";

const exec = promisify(execFile);
const journalModule = new URL("./journal.ts", import.meta.url).href;
const codecModule = new URL("../eventCodec.ts", import.meta.url).href;

function scratch(): string {
  return join(mkdtempSync(join(tmpdir(), "coordination-journal-")), "coordination");
}

function event(key: string, previous?: RecordedEvent): RecordedEvent {
  const draft = {
    actor: { conversation: null, crew: "game-coordinator" },
    at: "2026-11-22T00:00:00.000Z",
    key,
    kind: "test.noted",
    payload: { key },
    prevHash: previous?.hash ?? GENESIS,
    seq: (previous?.seq ?? 0) + 1,
  };
  return { ...draft, hash: eventHash(draft) };
}

function chain(...keys: string[]): RecordedEvent[] {
  const events: RecordedEvent[] = [];
  for (const key of keys) {
    events.push(event(key, events.at(-1)));
  }
  return events;
}

const WRITE = `
  const [, journalModule, codecModule, root, mode, key] = process.argv;
  const {openFileJournal} = await import(journalModule);
  const {eventHash} = await import(codecModule);
  openFileJournal(root).withWriter((writer) => {
    if (mode === "hold") {
      process.stdout.write("locked\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    const previous = writer.events().at(-1);
    const draft = {
      actor: { conversation: null, crew: "game-coordinator" },
      at: "2026-11-22T00:00:00.000Z",
      key,
      kind: "test.noted",
      payload: {key},
      prevHash: previous?.hash ?? "0".repeat(64),
      seq: (previous?.seq ?? 0) + 1,
    };
    writer.commit([{...draft, hash: eventHash(draft)}]);
  });
`;

function args(root: string, mode: string, key = ""): string[] {
  return ["--input-type=module", "-e", WRITE, journalModule, codecModule, root, mode, key];
}

it("reads nothing from a missing journal and appends one batch per commit", () => {
  const root = scratch();
  const journal = openFileJournal(root);
  expect(journal.events()).toEqual([]);
  expect(journal.events({ hash: GENESIS, seq: 3 })).toBeUndefined();
  const [first, second, third] = chain("first", "second", "third");
  journal.withWriter((writer) => writer.commit([first!, second!]));
  journal.withWriter((writer) => writer.commit([third!]));
  expect(readdirSync(join(root, "journal", "batches"))).toEqual([
    "0000000000000001.json",
    "0000000000000003.json",
  ]);
  expect(journal.events()).toEqual([first, second, third]);
  expect(journal.events(first)).toEqual([second, third]);
  expect(journal.events(third)).toEqual([]);
  expect(journal.events({ ...second!, hash: first!.hash })).toBeUndefined();
});

it("refuses a commit that does not continue the journal and a tampered batch", () => {
  const root = scratch();
  const journal = openFileJournal(root);
  const [first, second] = chain("first", "second");
  journal.withWriter((writer) => writer.commit([first!]));
  expect(() => journal.withWriter((writer) => writer.commit([first!]))).toThrow(
    "journal-chain-broken",
  );
  journal.withWriter((writer) => writer.commit([second!]));
  const file = join(root, "journal", "batches", "0000000000000002.json");
  const batch = JSON.parse(readFileSync(file, "utf8")) as { events: RecordedEvent[] };
  writeFileSync(file, `${canonicalJson({ ...batch, events: [{ ...second!, key: "edited" }] })}\n`);
  expect(() => journal.events()).toThrow("journal-chain-broken: at seq 2");
  writeFileSync(file, "{}\n");
  expect(() => journal.events()).toThrow("journal-corrupt: batches/0000000000000002.json");
});

it("names the stray file and the position of a missing batch", () => {
  const root = scratch();
  const journal = openFileJournal(root);
  for (const each of chain("first", "second", "third")) {
    journal.withWriter((writer) => writer.commit([each]));
  }
  const batches = join(root, "journal", "batches");
  writeFileSync(join(batches, "notes.txt"), "stray\n");
  expect(() => journal.events()).toThrow("journal-corrupt: batches/notes.txt");
  rmSync(join(batches, "notes.txt"));
  rmSync(join(batches, "0000000000000002.json"));
  expect(() => journal.events()).toThrow("journal-chain-broken: at seq 2");
});

it("replaces the journal in one swap and reports a reader's head as gone", () => {
  const root = scratch();
  const journal = openFileJournal(root);
  const old = chain("first", "second", "third");
  journal.withWriter((writer) => writer.commit(old));
  const fresh = chain("kept");
  journal.withWriter((writer) => {
    writer.replace(fresh);
    expect(writer.events()).toEqual(fresh);
  });
  expect(journal.events()).toEqual(fresh);
  expect(journal.events(old[2])).toBeUndefined();
  expect(readdirSync(root).sort()).toEqual(["journal", "writer.lock"]);
});

it("finishes a replacement interrupted between its renames and drops a partial one", () => {
  const root = scratch();
  const journal = openFileJournal(root);
  journal.withWriter((writer) => writer.commit(chain("first", "second")));
  const fresh = chain("kept");
  journal.withWriter((writer) => writer.replace(fresh));
  renameSync(join(root, "journal"), join(root, "journal.next"));
  expect(journal.events()).toEqual(fresh);
  journal.withWriter((writer) => expect(writer.events()).toEqual(fresh));
  mkdirSync(join(root, "journal.next", "batches"), { recursive: true });
  journal.withWriter(() => undefined);
  expect(readdirSync(root).sort()).toEqual(["journal", "writer.lock"]);
  expect(journal.events()).toEqual(fresh);
});

it("serializes independent append processes without losing either event", async () => {
  const root = scratch();
  await Promise.all([
    exec(process.execPath, args(root, "append", "one")),
    exec(process.execPath, args(root, "append", "two")),
  ]);
  const events = openFileJournal(root).events()!;
  expect(events.map(({ seq }) => seq)).toEqual([1, 2]);
  expect(events.map(({ key }) => key).sort()).toEqual(["one", "two"]);
  expect(events[1]?.prevHash).toBe(events[0]?.hash);
});

it("bounds lock contention and permits a writer once the lock holder exits", async () => {
  const root = scratch();
  const child = spawn(process.execPath, args(root, "hold"), { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  try {
    const [data] = await once(child.stdout, "data");
    expect(String(data)).toBe("locked\n");
    expect(() => openFileJournal(root, { lockTimeoutSeconds: 0.2 }).withWriter(() => {})).toThrow(
      "journal-busy",
    );
  } finally {
    child.kill();
    await closed;
  }
  const journal = openFileJournal(root);
  const [first] = chain("first");
  journal.withWriter((writer) => writer.commit([first!]));
  expect(journal.events()).toEqual([first]);
});

it("asks its guard before a write makes anything, and again under the lock", () => {
  const root = scratch();
  const refuseAt = (call: number) => {
    let calls = 0;
    const guard = () => {
      calls += 1;
      if (calls === call) {
        throw new Error("refused");
      }
    };
    openFileJournal(root, { guard }).withWriter((writer) => writer.commit(chain("one")));
  };
  expect(() => refuseAt(1)).toThrow("refused");
  expect(existsSync(root)).toBe(false);
  // What the writer waited for can have moved the store.
  expect(() => refuseAt(2)).toThrow("refused");
  expect(existsSync(join(root, "journal"))).toBe(false);
  refuseAt(3);
  expect(openFileJournal(root).events()).toEqual(chain("one"));
});
