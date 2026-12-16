import { describe, expect, it } from "vitest";

import { type Cursor, LOG_FILE } from "../ingest.ts";
import { busEventId } from "../messages/notices.ts";
import { convertBusLog } from "./canonicalBusLog.ts";

const APP = "example-app";
const IDENTITY = { dev: 1, inode: 2 };
const AT = "2026-12-16T06:00:00.000Z";

function event(key: string) {
  return {
    at: AT,
    detail: "Départ",
    id: busEventId(APP, "scheduled-status", key),
    key,
    kind: "runner",
    schema: 1,
    sha: null,
    status: "ok",
    type: "scheduled-status",
    work: null,
  };
}

function cursor(offset: number, id: string): Cursor {
  return {
    ...IDENTITY,
    at: AT,
    file: LOG_FILE,
    firstId: id,
    lastId: id,
    lines: 1,
    offset,
    schema: 1,
  };
}

describe("offline bus conversion", () => {
  it("preserves event IDs and translates the consumed byte boundary", () => {
    const first = event("first");
    const next = event("next");
    const consumed = Buffer.from(`${JSON.stringify({ ...first, game: APP })}\r\n`);
    const pending = Buffer.from(`${JSON.stringify({ ...next, appId: APP })}\ntruncated`);
    const result = convertBusLog(
      APP,
      Buffer.concat([consumed, pending]),
      IDENTITY,
      cursor(consumed.length, first.id),
    );
    const modern = Buffer.from(`${JSON.stringify({ ...first, appId: APP })}\r\n`);
    expect(result.bytes).toEqual(Buffer.concat([modern, pending]));
    expect(result.cursor).toEqual({
      at: AT,
      file: LOG_FILE,
      firstId: first.id,
      lastId: first.id,
      lines: 1,
      offset: modern.length,
      schema: 1,
    });
  });

  it("refuses an incorrect source identity, cursor boundary or recorded last event", () => {
    const first = event("first");
    const bytes = Buffer.from(`${JSON.stringify({ ...first, game: APP })}\n`);
    const bound = cursor(bytes.length, first.id);
    expect(() => convertBusLog(APP, bytes, { ...IDENTITY, inode: 3 }, bound)).toThrow(
      "cursor bound to the source",
    );
    expect(() => convertBusLog(APP, bytes, IDENTITY, { ...bound, offset: 5 })).toThrow(
      "cursor bound to the source",
    );
    expect(() => convertBusLog(APP, bytes, IDENTITY, { ...bound, lastId: null })).toThrow(
      "consumed prefix",
    );
    expect(() => convertBusLog("wrong-app", bytes, IDENTITY)).toThrow("conflicting app identity");
  });
});
