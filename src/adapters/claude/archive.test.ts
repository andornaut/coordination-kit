import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import { scratchDirectory } from "../../core/testFixtures.ts";
import { claudeArchived, claudeSettingsFile } from "./archive.ts";
import { ARCHIVE_RECORD, writeRecords } from "./testFixture.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const ARCHIVED_AT = Date.parse(ARCHIVE_RECORD.timestamp);
const user = (fields: object) => ({ type: "user", message: { content: "text" }, ...fields });
const QUOTE = `  ∷ ${ARCHIVE_RECORD.content}`;

function archived(records: readonly object[], launchedAt?: number): boolean {
  const base = scratchDirectory("archive-");
  writeRecords(join(base, "claude", "projects", "project"), ID, records);
  if (launchedAt !== undefined) {
    const file = claudeSettingsFile(join(base, "launch"), ID);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{}");
    utimesSync(file, launchedAt / 1000, launchedAt / 1000);
  }
  return claudeArchived({ CLAUDE_CONFIG_DIR: join(base, "claude") }, base, ID);
}

it.each([
  ["an archive", [ARCHIVE_RECORD], true],
  [
    "an archive before a long record that ends no use of the session",
    [ARCHIVE_RECORD, { type: "attachment", text: "x".repeat(600_000) }],
    true,
  ],
  [
    "an archive before a task notification, a wake and a tool result",
    [
      ARCHIVE_RECORD,
      user({ origin: { kind: "task-notification" } }),
      user({ isMeta: true, origin: { kind: "channel" } }),
      user({ toolUseResult: {} }),
    ],
    true,
  ],
  [
    "an archive before a typed prompt",
    [ARCHIVE_RECORD, user({ origin: { kind: "human" } })],
    false,
  ],
  ["an archive before a prompt without an origin", [ARCHIVE_RECORD, user({})], false],
  [
    "an archive before a reconnection",
    [ARCHIVE_RECORD, { type: "system", subtype: "bridge_status", content: "active" }],
    false,
  ],
  ["a lost connection", [{ ...ARCHIVE_RECORD, content: "Remote Control disconnected" }], false],
  [
    "an archive that the conversation quotes",
    [
      user({ message: { content: QUOTE }, toolUseResult: { stdout: QUOTE } }),
      { type: "assistant", message: { content: QUOTE } },
    ],
    false,
  ],
  ["no records", [], false],
])("reads %s", (_name, records, expected) => {
  expect(archived(records)).toBe(expected);
});

it("counts no archive before the last launch by the kit", () => {
  expect(archived([ARCHIVE_RECORD], ARCHIVED_AT + 1000)).toBe(false);
  expect(archived([ARCHIVE_RECORD], ARCHIVED_AT - 1000)).toBe(true);
});

it("counts no archive without a transcript", () => {
  expect(claudeArchived({ HOME: scratchDirectory("archive-") }, "/nonexistent", ID)).toBe(false);
});
