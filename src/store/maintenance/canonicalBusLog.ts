import { isRecord } from "../../core/encoding/pyjson.ts";
import { type Cursor, LOG_FILE, parseBusLine } from "../ingest.ts";

type FileIdentity = Pick<Cursor, "dev" | "inode">;

function convertLine(appId: string, bytes: Buffer): { bytes: Buffer; id: string | null } {
  const raw = bytes.toString("utf8");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { bytes, id: null };
  }
  if (!isRecord(value) || !Object.hasOwn(value, "game")) {
    return { bytes, id: parseBusLine(appId, raw)?.id ?? null };
  }
  const { game, ...rest } = value;
  if (game !== appId || (rest.appId !== undefined && rest.appId !== appId)) {
    throw new Error("bus conversion found a conflicting app identity");
  }
  const modern = JSON.stringify({ ...rest, appId });
  const event = parseBusLine(appId, modern);
  if (event === null) {
    throw new Error("bus conversion could not validate a legacy event");
  }
  return { bytes: Buffer.from(modern + (raw.endsWith("\r") ? "\r" : "")), id: event.id };
}

/** Convert detached log bytes and translate the cursor through the same complete line boundary. */
export function convertBusLog(
  appId: string,
  source: Buffer,
  sourceFile: FileIdentity,
  cursor?: Cursor,
): { bytes: Buffer; cursor?: Omit<Cursor, keyof FileIdentity> } {
  if (
    cursor !== undefined &&
    (cursor.file !== LOG_FILE ||
      cursor.dev !== sourceFile.dev ||
      cursor.inode !== sourceFile.inode ||
      cursor.offset < 0 ||
      cursor.offset > source.length ||
      (cursor.offset > 0 && source[cursor.offset - 1] !== 0x0a))
  ) {
    throw new Error("bus conversion requires a cursor bound to the source log");
  }
  const chunks: Buffer[] = [];
  const newline = Buffer.from("\n");
  let offset = 0;
  let newOffset = 0;
  let lineCount = 0;
  let logFirstId: string | null = null;
  let convertedCursor = cursor?.offset === 0 ? { ...cursor, offset: 0 } : undefined;
  while (offset < source.length) {
    const end = source.indexOf(0x0a, offset);
    if (end < 0) {
      chunks.push(source.subarray(offset));
      break;
    }
    const line = convertLine(appId, source.subarray(offset, end));
    chunks.push(line.bytes, newline);
    offset = end + 1;
    newOffset += line.bytes.length + 1;
    if (++lineCount === 1) {
      logFirstId = line.id;
    }
    if (cursor?.offset === offset) {
      if (cursor.lines !== lineCount || cursor.lastId !== line.id) {
        throw new Error("bus conversion could not verify the consumed prefix");
      }
      convertedCursor = { ...cursor, offset: newOffset };
    }
  }
  if (cursor !== undefined) {
    if (
      convertedCursor === undefined ||
      cursor.firstId !== logFirstId ||
      (cursor.offset === 0 && cursor.lines !== 0)
    ) {
      throw new Error("bus conversion could not verify the source cursor");
    }
    const { at, file, firstId, lastId, lines, offset, schema } = convertedCursor;
    return {
      bytes: Buffer.concat(chunks),
      cursor: { at, file, firstId, lastId, lines, offset, schema },
    };
  }
  return { bytes: Buffer.concat(chunks) };
}
