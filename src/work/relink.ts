// Links to work files that `summary close` deletes, in the Markdown files that stay.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import type { GitRunner } from "../core/git.ts";

const INLINE = /\[([^\]\n]*)\]\(<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\)/gu;
const REFERENCE = /^(\s{0,3}\[[^\]]+\]:\s*)<?([^\s>]+)>?/gmu;
const ABSOLUTE = /^[a-z][a-z0-9+.-]*:/iu;

/** The summary that cites a deleted work file. */
interface Home {
  readonly path: string;
  readonly title: string;
}

interface Relinked {
  readonly path: string;
  readonly text: string;
  /** Reference definitions of a deleted file that no summary cites: nothing can replace them. */
  readonly left: readonly { readonly id: string; readonly line: number }[];
}

/**
 * Each Markdown file under `top` that links to a file in `gone`, repository path to work ID, by path
 * or repository URL, with those links replaced: by the summary in `homes` that cites the ID, else by
 * the text of the link and the ID. A link text that is only the ID gains the title of the summary. A
 * file in `homes` itself names the ID without a link. A URL of another revision than `branch` stays:
 * the file still exists there.
 */
export function relink(
  git: GitRunner,
  branch: string,
  gone: ReadonlyMap<string, string>,
  homes: ReadonlyMap<string, Home>,
  top: string,
): Relinked[] {
  const summaries = new Set([...homes.values()].map((home) => home.path));
  const listing = git(top, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "*.md",
  ]);
  return [...new Set(listing.split("\0"))]
    .filter((path) => path !== "" && !gone.has(path) && existsSync(join(top, path)))
    .sort()
    .flatMap((path) => {
      const before = readFileSync(join(top, path), "utf8");
      const left: { id: string; line: number }[] = [];
      /** The deleted file a link names, with the link to its summary, if one cites it. */
      const resolve = (link: string) => {
        const target = link.replace(/[#?].*$/u, "");
        const file = ABSOLUTE.test(target)
          ? [...gone.keys()].find((name) => target.endsWith(`/${branch}/${name}`))
          : posix.normalize(posix.join(dirname(path), target));
        const id = file === undefined ? undefined : gone.get(file);
        if (id === undefined) {
          return undefined;
        }
        const home = summaries.has(path) ? undefined : homes.get(id);
        if (home === undefined) {
          return { id };
        }
        const to = ABSOLUTE.test(target)
          ? target.slice(0, -file!.length) + home.path
          : posix.relative(dirname(path), home.path);
        return { id, title: home.title, to };
      };
      const inline = before.replaceAll(INLINE, (whole, label: string, link: string) => {
        const found = resolve(link);
        if (found === undefined) {
          return whole;
        }
        if (found.to !== undefined) {
          const name = label === found.id ? `${label} (${found.title})` : label;
          return `[${name}](${found.to})`;
        }
        return label.includes(found.id) ? label : `${label} (${found.id})`;
      });
      const text = inline.replaceAll(
        REFERENCE,
        (whole, start: string, link: string, at: number) => {
          const found = resolve(link);
          if (found !== undefined && found.to === undefined) {
            left.push({ id: found.id, line: inline.slice(0, at).split("\n").length });
          }
          return found?.to === undefined ? whole : `${start}${found.to}`;
        },
      );
      return text === before && left.length === 0 ? [] : [{ left, path, text }];
    });
}
