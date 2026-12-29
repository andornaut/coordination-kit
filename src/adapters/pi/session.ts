// Where Pi keeps its conversations: a file for each, whose first line names its working directory. Pi
// opens an ID only in that directory, and creates an empty conversation with the ID elsewhere.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { isRecord } from "../../core/validate.ts";

const expanded = (path: string, home: string): string => path.replace(/^~(?=\/|$)/u, home);

/** The `sessionDir` of the Pi settings in DIRECTORY, if any. */
function configuredDir(directory: string): string | undefined {
  try {
    const settings: unknown = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8"));
    const dir = isRecord(settings) ? settings.sessionDir : undefined;
    return typeof dir === "string" && dir ? dir : undefined;
  } catch {
    return undefined;
  }
}

const entries = (directory: string): string[] => {
  try {
    return readdirSync(directory).map((name) => join(directory, name));
  } catch {
    return [];
  }
};

/** The working directory in the first line of the conversation FILE, or null. */
function workingDirectory(file: string): string | null {
  try {
    const [first = ""] = readFileSync(file, "utf8").split("\n", 1);
    const header: unknown = JSON.parse(first);
    return isRecord(header) && typeof header.cwd === "string" ? header.cwd : null;
  } catch {
    return null;
  }
}

/**
 * The file of `conversation` that Pi has to copy to go on with it in `cwd`, as after a rename of that
 * folder, or null when Pi finds it there or has none. Fails when the folder got an earlier name
 * back: Pi would open the older copy that it has for that one, and does not replace it.
 */
export function piMoved(env: NodeJS.ProcessEnv, conversation: string, cwd: string): string | null {
  const home = env.HOME || homedir();
  const agent = expanded(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), home);
  const one =
    env.PI_CODING_AGENT_SESSION_DIR || configuredDir(join(cwd, ".pi")) || configuredDir(agent);
  const directories = one ? [resolve(cwd, expanded(one, home))] : entries(join(agent, "sessions"));
  const [newest, ...older] = directories
    .flatMap(entries)
    .filter((file) => file.endsWith(`_${conversation}.jsonl`))
    .map((file) => ({ cwd: workingDirectory(file), file, time: statSync(file).mtimeMs }))
    .toSorted((a, b) => b.time - a.time);
  // Pi names the directory without symbolic links.
  const here = existsSync(cwd) ? realpathSync(cwd) : cwd;
  if (newest?.cwd == null || newest.cwd === here) {
    return null;
  }
  const local = older.find((copy) => copy.cwd === here);
  if (local === undefined) {
    return newest.file;
  }
  // The other folder exists when the workspace was copied, and each goes on with its own.
  if (existsSync(newest.cwd)) {
    return null;
  }
  throw new Error(
    `Pi would open an older copy of the conversation, ${local.file}, because its folder had this ` +
      `name before. The newest copy is ${newest.file}. Move the one that you do not want out of its folder`,
  );
}
