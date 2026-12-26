// Check the packaged docs against `files` in package.json: each listed doc exists, each doc of a
// packaged folder is listed, and no doc links by relative path to a file that the package leaves out.
// Usage: node scripts/docs-check.ts. It runs in lint, so a change to docs alone is checked too.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The folders whose Markdown files must all be packaged. */
const FOLDERS = ["docs", "docs/guides", "docs/reference", "docs/design"];

const LINK = /\]\(([^)\s]+)\)/g;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** The relative link targets of Markdown TEXT by line. Fenced blocks and code spans have none. */
function links(text: string): { line: number; target: string }[] {
  let fenced = false;
  return text.split("\n").flatMap((content, index) => {
    if (/^\s*(```|~~~)/.test(content)) {
      fenced = !fenced;
      return [];
    }
    return fenced
      ? []
      : [...content.replaceAll(/`[^`]*`/g, "").matchAll(LINK)]
          .map(([, target = ""]) => ({ line: index + 1, target: target.split("#")[0] ?? "" }))
          .filter(({ target }) => target && !SCHEME.test(target));
  });
}

function findings(root: string): string[] {
  const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    files: string[];
  };
  const docs = files.filter((file) => file.endsWith(".md"));
  const unlisted = FOLDERS.flatMap((folder) =>
    readdirSync(join(root, folder))
      .filter((name) => name.endsWith(".md"))
      .map((name) => `${folder}/${name}`),
  ).filter((doc) => !docs.includes(doc));
  const shipped = (path: string) =>
    files.some((file) => file === path || file.startsWith(`${path}/`));
  return [
    ...unlisted.map((doc) => `${doc}: not in files of package.json`),
    ...docs.flatMap((doc) =>
      existsSync(join(root, doc))
        ? links(readFileSync(join(root, doc), "utf8"))
            .filter(({ target }) => !shipped(relative(root, resolve(root, dirname(doc), target))))
            .map(({ line, target }) => `${doc}:${line}: links to ${target}, which is not packaged`)
        : [`${doc}: listed in files of package.json, but missing`],
    ),
  ];
}

const found = findings(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
for (const finding of found) {
  console.error(`docs-check: ${finding}`);
}
if (found.length) {
  process.exitCode = 1;
}
