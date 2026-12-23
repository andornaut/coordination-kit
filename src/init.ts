// `init --app PATH...`: set up a workspace root. It installs the missing kits, writes the
// configuration files that do not exist, registers each app and runs `check`. Every refusal comes
// before the first write, and a repeat changes only what is still missing.
import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, join, relative, resolve } from "node:path";

import workspacePackage from "../package.json" with { type: "json" };
import { runCheck } from "./check.ts";
import { ckJson } from "./coordination-cli.ts";
import { kitProblems, kitVersions } from "./installed-kits.ts";
import type { Problem } from "./problems.ts";
import { Refusal } from "./refusal.ts";
import { printReport } from "./report.ts";
import { quote } from "./shell-quote.ts";
import type { Env, Harness, Json, Ports, Request } from "./types.ts";
import { errorMessage, isObject } from "./values.ts";
import { SETTINGS_SCHEMA } from "./workspace-settings.ts";

const COORDINATION_SCHEMA = 3;
/** Coordination Kit's longest app ID, display name and short name. */
const MAX = { id: 64, name: 32, short: 8 };
const IGNORED = ["/node_modules/", "/.*-kit/"];

/** The release archive of each kit that this release was built and tested with. */
const ARCHIVES = {
  coordinationKit: workspacePackage.devDependencies["@andornaut/coordination-kit"],
  deliveryKit: workspacePackage.devDependencies["@andornaut/delivery-kit"],
  workspaceKit:
    "https://github.com/andornaut/workspace-kit/releases/download/" +
    `v${workspacePackage.version}/workspace-kit-${workspacePackage.version}.tgz`,
};

const CLIENTS: Record<Harness, string> = {
  claude: "claude",
  codex: "codex",
  mistral: "vibe",
  pi: "pi",
  "pi-roam": "pi-roam",
};

/** The resolved directory when it is the top of a primary Git checkout, else a refusal. */
function primaryCheckout(path: string): string {
  const refuse = (reason: string) =>
    new Refusal("checkout-not-primary", `${path}: ${reason}`, { path });
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw refuse("not a directory");
  }
  const directory = realpathSync(path);
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  let lines: string[];
  try {
    lines = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { cwd: directory, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
    ).split("\n");
  } catch (error) {
    const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: string };
    if (code === "ENOENT") {
      throw refuse("git is not installed or not on PATH");
    }
    throw refuse(`not a Git checkout: ${String(stderr ?? "").trim() || errorMessage(error)}`);
  }
  const [top, gitDir, commonDir] = lines;
  if (top !== directory) {
    throw refuse(`not the top of its Git checkout, which is ${top}`);
  }
  if (gitDir !== commonDir) {
    throw refuse("a linked worktree");
  }
  return directory;
}

/** A JSON object file, or null when it does not exist. Anything else in it is a refusal. */
function readObject(path: string): Json | null {
  if (!existsSync(path)) {
    return null;
  }
  let value: unknown;
  let reason = "not a JSON object";
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    reason = errorMessage(error);
  }
  if (!isObject(value)) {
    throw new Refusal("config-invalid", `${path}: ${reason}`, { path });
  }
  return value;
}

/**
 * A short name for ID that no app in TAKEN has as its ID or short name. It leaves out the first words
 * that ID shares with one of the other app IDS, which would not tell the apps apart.
 */
export function shortName(id: string, taken: ReadonlySet<string>, ids: string[] = []): string {
  if (id.length <= MAX.short) {
    return id;
  }
  const words = id.split(/[-_]+/);
  const shared = ids.map((other) => {
    const found = other.split(/[-_]+/);
    const end = words.findIndex((word, index) => word !== found[index]);
    return end === -1 ? 0 : end;
  });
  const base = words.slice(Math.max(0, ...shared)).join("-");
  const cut = (length: number) => {
    const start = base.slice(0, length);
    // Whole words, unless the first one alone is too long.
    const end = base.length > length && base[length] !== "-" ? start.lastIndexOf("-") : -1;
    return (end > 0 ? start.slice(0, end) : start).replace(/-+$/, "");
  };
  let short = cut(MAX.short);
  for (let number = 2; taken.has(short); number++) {
    short = `${cut(MAX.short - String(number).length)}${number}`;
  }
  return short;
}

/** The app ID that the name of DIRECTORY gives. */
const appId = (directory: string): string =>
  basename(directory)
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, MAX.id);

interface AppReport {
  id: string;
  path: string;
  action: "added" | "unchanged";
}

/** CONFIG with an app for each of DIRECTORIES that it does not have yet. */
function addApps(
  root: string,
  file: string,
  config: Json | null,
  directories: string[],
): { apps: Json; report: AppReport[] } {
  if (config !== null && (config.schema !== COORDINATION_SCHEMA || !isObject(config.apps))) {
    const reason = `needs schema ${COORDINATION_SCHEMA} and apps`;
    throw new Refusal("config-invalid", `${file}: ${reason}`, { path: file });
  }
  const apps: Json = { ...(config?.apps as Json | undefined) };
  const pathOf = (app: unknown) =>
    isObject(app) && typeof app.path === "string" ? resolve(root, app.path) : null;
  const report = directories.map((directory): AppReport => {
    const present = Object.keys(apps).find((id) => {
      const path = pathOf(apps[id]);
      return path !== null && existsSync(path) && realpathSync(path) === directory;
    });
    if (present !== undefined) {
      return { id: present, path: directory, action: "unchanged" };
    }
    const id = appId(directory);
    const taken = new Set(
      Object.entries(apps).flatMap(([other, app]) => [
        other,
        ...(isObject(app) && typeof app.short === "string" ? [app.short] : []),
      ]),
    );
    if (!id || taken.has(id)) {
      const reason = id ? `app ID ${id} is taken` : "its name gives no app ID";
      throw new Refusal("app-id-unavailable", `${directory}: ${reason}. Add it to ${file}`, {
        path: directory,
      });
    }
    const ids = [...Object.keys(apps), ...directories.map(appId)].filter((other) => other !== id);
    const short = shortName(id, taken, ids);
    apps[id] = {
      ...(id.length > MAX.name ? { name: id.slice(0, MAX.name) } : {}),
      ...(short === id ? {} : { short }),
      path: relative(root, directory) || ".",
    };
    return { id, path: directory, action: "added" };
  });
  return { apps, report };
}

/** Install the kits ARCHIVES names, and what package.json already names, at ROOT. */
export function installKits(root: string, archives: string[], env: Env): void {
  // npx passes its own options to its children this way.
  const rest = { ...env };
  delete rest.npm_config_legacy_peer_deps;
  const { error, status } = spawnSync(
    "npm",
    [
      ...["install", "--prefix", root, "--save-dev", "--strict-peer-deps", "--ignore-scripts"],
      ...["--no-audit", "--no-fund", ...archives],
    ],
    // Standard output holds only the report.
    { cwd: root, env: rest as NodeJS.ProcessEnv, stdio: ["ignore", 2, 2] },
  );
  if (error || status !== 0) {
    throw new Error(`npm install failed: ${error?.message ?? `exit ${status}`}`);
  }
}

function onPath(name: string, env: Env): boolean {
  return (env.PATH ?? "").split(delimiter).some((directory) => {
    try {
      accessSync(join(directory, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Run a parsed `init`: print its report and return the exit code of its `check`. */
export function runInit(ports: Ports, request: Request): number {
  const env = ports.env ?? process.env;
  // COORDINATION_KIT_ROOT names the workspace of the session that runs this, not the new one.
  const root = primaryCheckout(resolve(request.root ?? process.cwd()));
  const directories = [...new Set(request.apps.map((path) => primaryCheckout(resolve(path))))];
  const file = (name: string) => join(root, name);
  const [appsFile, settingsFile, packageFile, ignoreFile] = [
    file("coordination-kit.json"),
    file("workspace-kit.json"),
    file("package.json"),
    file(".gitignore"),
  ];
  const config = readObject(appsFile);
  const packageJson = readObject(packageFile);
  readObject(settingsFile);
  const { apps, report } = addApps(root, appsFile, config, directories);
  const kits = kitVersions(root);
  const missing = (Object.keys(ARCHIVES) as (keyof typeof ARCHIVES)[]).filter(
    (kit) => kits.installed[kit] === null,
  );
  const wrong = kitProblems(kits).filter(({ code }) => code !== "kit-missing");
  if (wrong.length) {
    const reason = wrong.map(({ message, subject }) => `${subject}: ${message}`).join("; ");
    throw new Refusal("kit-unsupported", reason);
  }

  const changed: string[] = [];
  const write = (path: string, text: string) => {
    writeFileSync(path, text);
    changed.push(path);
  };
  const writeJson = (path: string, value: Json) =>
    write(path, `${JSON.stringify(value, null, 2)}\n`);
  const ignored = existsSync(ignoreFile) ? readFileSync(ignoreFile, "utf8") : "";
  const lines = IGNORED.filter((line) => !ignored.split("\n").includes(line));
  if (lines.length) {
    const separator = ignored && !ignored.endsWith("\n") ? "\n" : "";
    appendFileSync(ignoreFile, `${separator}${lines.join("\n")}\n`);
    changed.push(ignoreFile);
  }
  if (missing.length) {
    if (packageJson === null) {
      writeFileSync(packageFile, `${JSON.stringify({ private: true }, null, 2)}\n`);
    }
    const named: Json = {
      ...(packageJson?.dependencies as Json | undefined),
      ...(packageJson?.devDependencies as Json | undefined),
    };
    // A kit that package.json names keeps its version.
    const archives = missing.filter(
      (kit) => named[`@andornaut/${kit.replace("Kit", "-kit")}`] === undefined,
    );
    (ports.installKits ?? installKits)(
      root,
      archives.map((kit) => ARCHIVES[kit]),
      env,
    );
    if (archives.length) {
      changed.push(packageFile, file("package-lock.json"));
    }
  }
  if (report.some(({ action }) => action === "added")) {
    writeJson(appsFile, { ...(config ?? { schema: COORDINATION_SCHEMA }), apps });
  }
  if (!existsSync(settingsFile)) {
    writeJson(settingsFile, { schema: SETTINGS_SCHEMA });
  }
  for (const { action, path } of report) {
    const work = join(path, "docs/work");
    if (action === "added" && !existsSync(work)) {
      mkdirSync(work, { recursive: true });
      write(join(work, ".gitkeep"), "");
    }
  }

  // It writes the managed section of each untracked AGENTS.md, with the general rules.
  ckJson(ports, root, ["init"]);
  let check: Json = {};
  const code = runCheck(
    { ...ports, output: (text) => (check = JSON.parse(text) as Json) },
    { ...request, root, format: "json" },
  );
  const at = `--root ${quote(root)}`;
  const kit = `npm --prefix ${quote(root)} exec -- workspace-kit`;
  const harnesses = (Object.keys(CLIENTS) as Harness[]).filter((name) =>
    onPath(CLIENTS[name], env),
  );
  // Sessions start without a Git remote. Any other problem comes first.
  const startable = (check.problems as { code: string }[]).every(
    (found) => found.code === "remote-missing",
  );
  const next = !startable
    ? [`${kit} check ${at}`]
    : (harnesses.length ? harnesses : ["HARNESS"]).map(
        (name) => `${kit} start --harness ${name} ${at}`,
      );
  printReport(ports, request, "cause", {
    schema: 2,
    root,
    apps: report,
    kits: kitVersions(root),
    changed,
    problems: check.problems as Problem[],
    warnings: check.warnings as Problem[],
    next,
  });
  return code;
}
