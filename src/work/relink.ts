// Links to work files that `summary close` deletes, in the Markdown files that stay.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";

import type { GitRunner } from "../core/git.ts";
import { WORK_ID_SOURCE } from "../core/ids.ts";
import { repositoryPath } from "./forgeRemote.ts";

const INLINE = /\[([^\]\n]*)\]\(<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\)/gu;
const REFERENCE = /^(\s{0,3}\[[^\]]+\]:\s*)<?([^\s>]+)>?/gmu;
const NOTED_ID = new RegExp(` \\((${WORK_ID_SOURCE})\\)`, "gu");
const TITLED_ID = new RegExp(`^(${WORK_ID_SOURCE}) \\(.*\\)$`, "u");
const ABSOLUTE = /^[a-z][a-z0-9+.-]*:/iu;

/** The summary that cites a deleted work file. */
interface Home {
  readonly path: string;
  readonly title: string;
}

interface Relinked {
  readonly path: string;
  readonly text: string;
}

/** The repositories of the remotes of the checkout `top`. */
function remoteRepositories(git: GitRunner, top: string): string[] {
  return [...git(top, ["remote", "-v"]).matchAll(/\t(.+) \((?:fetch|push)\)/gu)].flatMap(
    ([, url]) => repositoryPath(url!) ?? [],
  );
}

/**
 * Each Markdown file under `top` that links to a file in `gone`, repository path to work ID, by
 * path or repository URL, with those links replaced: by the summary in `homes` that cites the ID,
 * else by the text of the link and the ID, or in a link definition by `index`, the index of the
 * summaries. A link text that is only the ID gains the title of the summary. A file in `homes`
 * itself names the ID without a link. A URL of another repository than the remotes, or of another
 * revision than `branch`, stays: the file still exists there.
 */
export function relink(
  git: GitRunner,
  branch: string,
  gone: ReadonlyMap<string, string>,
  homes: ReadonlyMap<string, Home>,
  index: string,
  top: string,
): Relinked[] {
  const summaries = new Set([...homes.values()].map((home) => home.path));
  const repositories = remoteRepositories(git, top);
  const isOwn = (url: string) =>
    repositories.some((repository) => repositoryPath(url)?.startsWith(`${repository}/`));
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
      /**
       * The deleted item a link names, the summary that cites it, and `to`, a link of the same
       * form.
       */
      const resolve = (link: string) => {
        const target = link.replace(/[#?].*$/u, "");
        const absolute = ABSOLUTE.test(target);
        const file = absolute
          ? [...gone.keys()].find((name) => target.endsWith(`/${branch}/${name}`) && isOwn(target))
          : posix.normalize(posix.join(dirname(path), target));
        const id = file === undefined ? undefined : gone.get(file);
        return id === undefined
          ? undefined
          : {
              home: summaries.has(path) ? undefined : homes.get(id),
              id,
              to: (other: string) =>
                absolute
                  ? target.slice(0, -file!.length) + other
                  : posix.relative(dirname(path), other),
            };
      };
      const text = before
        .replaceAll(INLINE, (whole, label: string, link: string) => {
          const found = resolve(link);
          if (found === undefined) {
            return whole;
          }
          const { home, id, to } = found;
          if (home !== undefined) {
            return `[${label === id ? `${id} (${home.title})` : label}](${to(home.path)})`;
          }
          return label.includes(id) ? label : `${label} (${id})`;
        })
        .replaceAll(REFERENCE, (whole, start: string, link: string) => {
          const found = resolve(link);
          return found === undefined ? whole : start + found.to(found.home?.path ?? index);
        });
      return text === before ? [] : [{ path, text }];
    });
}

/**
 * `text` without whitespace, the dashes of a table and what `relink` changes in links to the
 * deleted items `gone`: equal for a file before and after a relink and a formatter, and not after
 * an edit of its words. The targets of links to summaries do not count.
 */
export function withoutLinks(gone: ReadonlySet<string>, text: string): string {
  const replaced = (link: string) =>
    link.includes("summaries/") || gone.has(basename(link.replace(/[#?].*$/u, ""), ".md"));
  return text
    .replaceAll(INLINE, (whole, label: string, link: string) =>
      replaced(link) ? label.replace(TITLED_ID, "$1") : whole,
    )
    .replaceAll(REFERENCE, (whole, start: string, link: string) => (replaced(link) ? start : whole))
    .replaceAll(NOTED_ID, (whole, id: string) => (gone.has(id) ? "" : whole))
    .replaceAll(/\s|-{3,}/gu, "");
}
