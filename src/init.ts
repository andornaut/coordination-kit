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
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";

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

/** The release archive of each kit that a workspace needs, as this release was built and tested with. */
const ARCHIVES = {
  coordinationKit: workspacePackage.devDependencies["@andornaut/coordination-kit"],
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
  action: "added" | "crews-added" | "unchanged";
}

/** Where the instructions of an app's crews are by default: in its own checkout, relative to ROOT. */
const instructionsRoot = (root: string, directory: string): Json =>
  directory === root ? {} : { instructionsRoot: join(relative(root, directory), "docs/crews") };

/** The crews that APP declares. An app without them has one crew, named after the app. */
const crewsOf = (app: unknown): string[] =>
  isObject(app) && Array.isArray(app.crews) ? app.crews.map(String) : [];

/**
 * CONFIG with an app for each of DIRECTORIES that it does not have yet, and with CREWS when it is new.
 * ADD names the crews that an existing app lacks, which Coordination Kit adds later, because it also
 * moves the app's records.
 */
function addApps(
  root: string,
  file: string,
  config: Json | null,
  directories: string[],
  crews: string[],
): { apps: Json; add: string[]; report: AppReport[] } {
  if (config !== null && (config.schema !== COORDINATION_SCHEMA || !isObject(config.apps))) {
    const reason = `needs schema ${COORDINATION_SCHEMA} and apps`;
    throw new Refusal("config-invalid", `${file}: ${reason}`, { path: file });
  }
  const apps: Json = { ...(config?.apps as Json | undefined) };
  let add: string[] = [];
  const pathOf = (app: unknown) =>
    isObject(app) && typeof app.path === "string" ? resolve(root, app.path) : null;
  const report = directories.map((directory): AppReport => {
    const present = Object.keys(apps).find((id) => {
      const path = pathOf(apps[id]);
      return path !== null && existsSync(path) && realpathSync(path) === directory;
    });
    if (present !== undefined) {
      const app = apps[present] as Json;
      const declared = crewsOf(app);
      // Coordination Kit calls an app's only crew main once the app gets another one.
      const known = declared.length ? declared : ["main"];
      add = crews.filter((crew) => !known.includes(crew));
      if (!add.length) {
        return { id: present, path: directory, action: "unchanged" };
      }
      if (app.instructionsRoot === undefined && config?.instructionsRoot === undefined) {
        apps[present] = { ...app, ...instructionsRoot(root, directory) };
      }
      return { id: present, path: directory, action: "crews-added" };
    }
    if (crews.length === 1) {
      throw new Refusal(
        "crew-alone",
        `${directory}: a new app has one crew without --crew. Name at least two crews, or none`,
        { path: directory },
      );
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
      ...(crews.length
        ? { crews, defaultCrew: crews[0], ...instructionsRoot(root, directory) }
        : {}),
    };
    return { id, path: directory, action: "added" };
  });
  return { apps, add, report };
}

/** The instructions files that the crews of the app ID need and do not have. */
function crewInstructions(root: string, config: Json, id: string): string[] {
  const app = (config.apps as Json)[id] as Json;
  const directory = String(app.instructionsRoot ?? config.instructionsRoot ?? "docs/crews");
  return crewsOf(app)
    .map((crew) => resolve(root, directory, `${crew}.md`))
    .filter((path) => !existsSync(path));
}

const crewTemplate = (crew: string): string =>
  `# ${crew}\n\nState this crew's responsibilities, its boundaries and how it works with the other crews.\n`;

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

/** Install the kits MISSING at ROOT, and return the files that this changes. */
function installMissing(
  ports: Ports,
  root: string,
  packageJson: Json | null,
  missing: (keyof typeof ARCHIVES)[],
  env: Env,
): string[] {
  const packageFile = join(root, "package.json");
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
  return archives.length ? [packageFile, join(root, "package-lock.json")] : [];
}

/** The commands to run after an init of ROOT whose check found PROBLEMS. */
function nextCommands(root: string, problems: Problem[], env: Env): string[] {
  const at = `--root ${quote(root)}`;
  const kit = `npm --prefix ${quote(root)} exec -- workspace-kit`;
  // Sessions start without a Git remote. Any other problem comes first.
  if (problems.some(({ code }) => code !== "remote-missing")) {
    return [`${kit} check ${at}`];
  }
  const harnesses = (Object.keys(CLIENTS) as Harness[]).filter((name) =>
    onPath(CLIENTS[name], env),
  );
  return (harnesses.length ? harnesses : ["HARNESS"]).map(
    (name) => `${kit} start --harness ${name} ${at}`,
  );
}

/** Run a parsed `init`: print its report and return the exit code of its `check`. */
export function runInit(ports: Ports, request: Request): number {
  const env = ports.env ?? process.env;
  // COORDINATION_KIT_ROOT names the workspace of the session that runs this, not the new one.
  const root = primaryCheckout(resolve(request.root ?? process.cwd()));
  const directories = [...new Set(request.apps.map((path) => primaryCheckout(resolve(path))))];
  const file = (name: string) => join(root, name);
  const [appsFile, settingsFile, ignoreFile] = [
    file("coordination-kit.json"),
    file("workspace-kit.json"),
    file(".gitignore"),
  ];
  const config = readObject(appsFile);
  const packageJson = readObject(file("package.json"));
  readObject(settingsFile);
  const { add, apps, report } = addApps(root, appsFile, config, directories, request.crews);
  const kits = kitVersions(root);
  const missing = (Object.keys(ARCHIVES) as (keyof typeof ARCHIVES)[]).filter(
    (kit) => kits.installed[kit] === null,
  );
  const wrong = kitProblems(kits, []).filter(({ code }) => code !== "kit-missing");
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
    changed.push(...installMissing(ports, root, packageJson, missing, env));
  }
  if (report.some(({ action }) => action !== "unchanged")) {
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

  if (request.crews.length) {
    const { id } = report[0]!;
    for (const crew of add) {
      const { workFiles } = ckJson(ports, root, ["crew", "add", `${id}/${crew}`]) as Json;
      changed.push(...(Array.isArray(workFiles) ? workFiles.map(String) : []));
    }
    for (const path of crewInstructions(root, readObject(appsFile)!, id)) {
      mkdirSync(dirname(path), { recursive: true });
      write(path, crewTemplate(basename(path, ".md")));
    }
  }

  // Coordination Kit writes the general rules to the managed section of each untracked AGENTS.md.
  ckJson(ports, root, ["init"]);
  let check: Json = {};
  const code = runCheck(
    { ...ports, output: (text) => (check = JSON.parse(text) as Json) },
    { ...request, root, format: "json" },
  );
  const problems = check.problems as Problem[];
  printReport(ports, request, "cause", {
    schema: 2,
    root,
    apps: report,
    kits: kitVersions(root),
    changed,
    problems,
    warnings: check.warnings as Problem[],
    next: nextCommands(root, problems, env),
  });
  return code;
}
