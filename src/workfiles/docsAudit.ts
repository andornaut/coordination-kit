import { realpathSync } from "node:fs";
import { posix } from "node:path";

// Local links and their fragments in the Markdown committed at HEAD: each must name a tracked file
// or directory, and a fragment into tracked Markdown must name one of its headings or explicit
// anchors. Symlinks, submodules and sensitive paths are never opened.
import type { GitRunner } from "../core/git.ts";
import { GIT_OBJECT_ID } from "../core/ids.ts";

type FindingCode = "broken-anchor" | "broken-link";

interface AuditFinding {
  readonly code: FindingCode;
  readonly line: number;
  readonly message: string;
  readonly path: string;
}

export interface DocsAudit {
  /** Tracked files differ from HEAD, which the audit reads. */
  readonly dirty: boolean;
  readonly findings: readonly AuditFinding[];
  readonly head: string;
}

interface Entry {
  readonly mode: string;
  readonly oid: string;
}

interface Link {
  readonly line: number;
  readonly target: string;
}

interface Document {
  readonly anchors: Set<string>;
  readonly links: readonly Link[];
}

const MARKDOWN = /\.md$/i;
const SCHEME = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/;

function sensitivePath(path: string): boolean {
  return path
    .split("/")
    .some((part) =>
      /^(?:\.env(?:[.-]|$)|\.git$|\.ssh$|\.gnupg$|\.?(?:credentials?|private|secrets?|vaults?)(?:\.|$))/i.test(
        part,
      ),
    );
}

function isFile(entry: Entry | undefined): boolean {
  return entry !== undefined && /^100[0-7]{3}$/.test(entry.mode);
}

function isMarkdownFile(entry: Entry, path: string): boolean {
  return MARKDOWN.test(path) && isFile(entry) && !sensitivePath(path);
}

/**
 * Enumerate the commit tree of the checkout `root`, or of its subdirectory `within` with paths
 * relative to it; symlinks and submodules are never opened. `dirty` reports tracked files that
 * differ from HEAD.
 */
function snapshot(
  git: GitRunner,
  root: string,
  within = "",
): { entries: Map<string, Entry>; head: string; dirty: boolean } {
  const run = (...args: string[]) => git(root, ["--no-replace-objects", ...args]);
  if (run("rev-parse", "--show-toplevel").replace(/\r?\n$/, "") !== realpathSync(root)) {
    throw new Error("the documentation check requires the Git checkout root");
  }
  if (
    run("config", "--null", "--name-only", "--list")
      .split("\0")
      .some((key) => /^(?:extensions\.partialclone|remote\..+\.promisor)$/i.test(key))
  ) {
    throw new Error("the documentation check requires a full local Git checkout");
  }
  const head = run("rev-parse", "--verify", "HEAD^{commit}").trim();
  if (!GIT_OBJECT_ID.test(head)) {
    throw new Error("the documentation check could not resolve a local HEAD commit");
  }
  const dirty =
    run(
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=no",
      "--ignore-submodules=all",
    ) !== "";
  const prefix = within === "" ? "" : `${within}/`;
  const entries = new Map<string, Entry>();
  for (const row of run("ls-tree", "-rtz", "--full-tree", head).split("\0")) {
    if (row === "") {
      continue;
    }
    const [, mode = "", oid = "", path = ""] =
      /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(row) ?? [];
    if (!GIT_OBJECT_ID.test(oid)) {
      throw new Error("invalid Git tree for the documentation check");
    }
    if (path.startsWith(prefix)) {
      entries.set(path.slice(prefix.length), { mode, oid });
    }
  }
  return { dirty, entries, head };
}

function proseLines(text: string): string[] {
  let fence = "";
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\r\n]/g, " "))
    .split(/\r?\n/)
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker !== null) {
        const [, run = "", rest = ""] = marker;
        if (fence === "" && !(run.startsWith("`") && rest.includes("`"))) {
          fence = run;
          return "";
        }
        if (run.startsWith(fence) && rest.trim() === "") {
          fence = "";
          return "";
        }
      }
      return fence === "" ? line : "";
    });
}

function headingAnchor(used: Set<string>, label: string): string {
  const slug = label
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\-\s]/gu, "")
    .replace(/\s/g, "-");
  if (slug === "") {
    return "";
  }
  let anchor = slug;
  for (let suffix = 1; used.has(anchor); suffix += 1) {
    anchor = `${slug}-${suffix}`;
  }
  used.add(anchor);
  return anchor;
}

const LINK_DESTINATION =
  /\]\(\s*(?:<([^<>]*)>|((?:[^\s()\\]|\\.|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REFERENCE_DESTINATION = /^ {0,3}\[[^\]]+\]:\s*(?:<([^<>]+)>|([^\s]+))/;
const EXPLICIT_ANCHOR = /<[a-z][\w-]*\b[^<>]*?\s(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

function links(line: string, number: number): Link[] {
  const plain = line.replace(/(`+).*?\1/g, "");
  const definition = REFERENCE_DESTINATION.exec(plain);
  const matches = definition === null ? [...plain.matchAll(LINK_DESTINATION)] : [definition];
  return matches.map((match) => ({
    line: number,
    target: (match[1] ?? match[2] ?? "").replace(/\\([\\()<>])/g, "$1"),
  }));
}

function localTarget(from: string, target: string): { anchor: string; path: string } | null {
  const hash = target.indexOf("#");
  const location = (hash < 0 ? target : target.slice(0, hash)).split("?")[0] ?? "";
  try {
    const decoded = decodeURIComponent(location);
    if (decoded.includes("\\") || [...decoded].some((character) => character < " ")) {
      return null;
    }
    const path =
      decoded === ""
        ? from
        : posix
            .normalize(
              decoded.startsWith("/") ? decoded.slice(1) : posix.join(posix.dirname(from), decoded),
            )
            .replace(/\/$/, "");
    if (path === ".." || path.startsWith("../") || path.startsWith("/")) {
      return null;
    }
    return {
      anchor: hash < 0 ? "" : decodeURIComponent(target.slice(hash + 1)),
      path: path === "" ? "." : path,
    };
  } catch {
    return null;
  }
}

function readDocument(text: string): Document {
  const anchors = new Set<string>();
  const usedSlugs = new Set<string>();
  const foundLinks: Link[] = [];
  const lines = proseLines(text);
  lines.forEach((line, index) => {
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
    const setext =
      line.trim() !== "" && !/^\s*[#<>]|^\s{4}/.test(line)
        ? /^ {0,3}(=+|-+)\s*$/.exec(lines[index + 1] ?? "")
        : null;
    if (heading !== null || setext !== null) {
      const anchor = headingAnchor(usedSlugs, (heading?.[2] ?? line).replace(/\s+#+\s*$/, ""));
      if (anchor !== "") {
        anchors.add(anchor);
      }
    }
    const plain = line.replace(/(`+).*?\1/g, "");
    for (const match of plain.matchAll(EXPLICIT_ANCHOR)) {
      anchors.add(match[1] ?? match[2] ?? "");
    }
    foundLinks.push(...links(line, index + 1));
  });
  return { anchors, links: foundLinks };
}

function linkFindings(
  path: string,
  links: readonly Link[],
  entries: ReadonlyMap<string, Entry>,
  documents: ReadonlyMap<string, Document>,
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const { line, target } of links) {
    if (SCHEME.test(target)) {
      continue;
    }
    const resolved = localTarget(path, target);
    const entry = resolved === null ? undefined : entries.get(resolved.path);
    if (
      resolved === null ||
      sensitivePath(resolved.path) ||
      (resolved.path !== "." && !isFile(entry) && entry?.mode !== "040000")
    ) {
      findings.push({
        code: "broken-link",
        line,
        message: "local target is not a tracked file or directory at HEAD",
        path,
      });
    } else if (resolved.anchor !== "") {
      const document = documents.get(resolved.path);
      if (document !== undefined && !document.anchors.has(resolved.anchor)) {
        findings.push({
          code: "broken-anchor",
          line,
          message: "local Markdown fragment does not resolve at HEAD",
          path,
        });
      }
    }
  }
  return findings;
}

function readBlob(git: GitRunner, root: string, entry: Entry): string {
  if (!isFile(entry)) {
    throw new Error("the documentation check cannot read a non-file Git tree entry");
  }
  return git(root, ["--no-replace-objects", "cat-file", "blob", entry.oid]);
}

/** Check the local links of the checked-in Markdown at HEAD, in the checkout or its `within`. */
export function auditDocs(git: GitRunner, root: string, within = ""): DocsAudit {
  const { dirty, entries, head } = snapshot(git, root, within);
  const documents = new Map<string, Document>();
  for (const [path, entry] of entries) {
    if (isMarkdownFile(entry, path)) {
      documents.set(path, readDocument(readBlob(git, root, entry)));
    }
  }
  const findings = [...documents]
    .flatMap(([path, document]) => linkFindings(path, document.links, entries, documents))
    .sort(
      (left, right) =>
        left.path.localeCompare(right.path) ||
        left.line - right.line ||
        left.code.localeCompare(right.code),
    );
  return { dirty, findings, head };
}
