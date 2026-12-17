// Read the regular-file subset of ustar emitted by npm pack. Never extract through a tar pathname.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import { ReasonedStoreError } from "../../store/types.ts";

const MAX_ARCHIVE = 64 * 1024 * 1024;
const BLOCK = 512;
export const SHA256 = /^[a-f0-9]{64}$/;
export const SOURCE_COMMIT = /^[a-f0-9]{40}$/;

export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function regularBytes(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ARCHIVE) {
      throw new Error(`${path}: expected a regular file of at most 64 MiB`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function field(header: Buffer, offset: number, size: number): string {
  const bytes = header.subarray(offset, offset + size);
  const end = bytes.indexOf(0);
  const value = end < 0 ? bytes : bytes.subarray(0, end);
  if (!isUtf8(value)) {
    throw new ReasonedStoreError("archive-invalid", "archive header is not UTF-8");
  }
  return value.toString();
}

function octal(header: Buffer, offset: number, size: number): number {
  const value = field(header, offset, size).trim();
  if (!/^[0-7]+$/.test(value)) {
    throw new ReasonedStoreError("archive-invalid", "invalid archive header number");
  }
  return Number.parseInt(value, 8);
}

export interface ArchiveFile {
  readonly bytes: Buffer;
  readonly mode: number;
}

export function archiveFiles(archive: Buffer): ReadonlyMap<string, ArchiveFile> {
  const tar = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE });
  const files = new Map<string, ArchiveFile>();
  for (let offset = 0; offset + BLOCK <= tar.length;) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      if (tar.length - offset >= 2 * BLOCK && tar.subarray(offset).every((byte) => byte === 0)) {
        return files;
      }
      break;
    }
    const checksum = header.reduce(
      (sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte),
      0,
    );
    if (
      field(header, 257, 6) !== "ustar" ||
      checksum !== octal(header, 148, 8) ||
      (header[156] !== 0 && header[156] !== 48)
    ) {
      throw new ReasonedStoreError("archive-invalid", "unsupported npm archive entry");
    }
    const prefix = field(header, 345, 155);
    const name = field(header, 0, 100);
    const pathname = prefix === "" ? name : `${prefix}/${name}`;
    const [top, ...parts] = pathname.split("/");
    const path = parts.join("/");
    if (
      top !== "package" ||
      parts.length === 0 ||
      parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part === "..") ||
      files.has(path) ||
      files.size >= 4096
    ) {
      throw new ReasonedStoreError("archive-invalid", "invalid npm archive path");
    }
    const size = octal(header, 124, 12);
    const start = offset + BLOCK;
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
    if (offset > tar.length) {
      throw new ReasonedStoreError("archive-invalid", "truncated npm archive entry");
    }
    const mode = (octal(header, 100, 8) & 0o111) === 0 ? 0o644 : 0o755;
    files.set(path, { bytes: tar.subarray(start, start + size), mode });
  }
  throw new ReasonedStoreError("archive-invalid", "missing npm archive end marker");
}
