// The optional `launch` object of coordination-kit.json: how the root starts and stops sessions and
// the Delivery Kit runner. Each key has a default.
import {
  checkArray,
  checkBoolean,
  checkEnum,
  checkObject,
  checkString,
  type Issues,
  type Json,
} from "../validate.ts";

/** MODEL is that of the sessions that the kit creates. Absent, the harness chooses. */
interface ModelConfig {
  readonly model?: string;
}

/** The `launch` object with the default of each absent key. */
export interface LaunchConfig {
  readonly delivery: { readonly managed: boolean; readonly notify: readonly string[] };
  readonly harnesses: {
    readonly claude: ModelConfig & { readonly remoteControl: boolean };
    readonly codex: ModelConfig;
    readonly pi: ModelConfig;
    readonly "pi-roam": ModelConfig & { readonly server: string };
    readonly vibe: ModelConfig;
  };
  readonly mode: "auto" | "bypass";
  /** Absent, the root's directory name gives it. */
  readonly tmuxSessionSuffix?: string;
}

/** A tmux session name: no `.` or `:`, which tmux targets use. */
export const TMUX_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The object at `at` with only the keys `optional`, or an empty one when it is absent or invalid.
 */
function section(issues: Issues, at: string, optional: readonly string[], value: unknown): Json {
  return value !== undefined && checkObject(issues, at, { optional, required: [] }, value)
    ? value
    : {};
}

/** The settings of HARNESS in HARNESSES: its model and the keys OPTIONAL. */
function harnessSection(
  issues: Issues,
  harness: string,
  optional: readonly string[],
  harnesses: Json,
): { model: ModelConfig; settings: Json } {
  const at = `/launch/harnesses/${harness}`;
  const settings = section(issues, at, ["model", ...optional], harnesses[harness]);
  const { model } = settings;
  return {
    model: model !== undefined && checkString(issues, `${at}/model`, null, model) ? { model } : {},
    settings,
  };
}

/** Validate `launch` and return it with its defaults, which hold only without an issue. */
export function checkLaunch(issues: Issues, value: unknown): LaunchConfig {
  const at = "/launch";
  const keys = ["delivery", "harnesses", "mode", "tmuxSessionSuffix"];
  const launch = section(issues, at, keys, value);
  const { mode = "auto", tmuxSessionSuffix } = launch;
  checkEnum(issues, `${at}/mode`, ["auto", "bypass"], mode);
  if (tmuxSessionSuffix !== undefined) {
    checkString(issues, `${at}/tmuxSessionSuffix`, TMUX_NAME, tmuxSessionSuffix);
  }

  const names = ["claude", "codex", "pi", "pi-roam", "vibe"];
  const harnesses = section(issues, `${at}/harnesses`, names, launch.harnesses);
  const claude = harnessSection(issues, "claude", ["remoteControl"], harnesses);
  const piRoam = harnessSection(issues, "pi-roam", ["server"], harnesses);
  const { remoteControl = false } = claude.settings;
  checkBoolean(issues, `${at}/harnesses/claude/remoteControl`, remoteControl);
  const { server = "default" } = piRoam.settings;
  checkString(issues, `${at}/harnesses/pi-roam/server`, SERVER_NAME, server);

  const { managed = false, notify = [] } = section(
    issues,
    `${at}/delivery`,
    ["managed", "notify"],
    launch.delivery,
  );
  checkBoolean(issues, `${at}/delivery/managed`, managed);
  if (checkArray(issues, `${at}/delivery/notify`, { unique: true }, notify)) {
    notify.forEach((address, index) => {
      checkString(issues, `${at}/delivery/notify/${index}`, null, address);
    });
  }
  return {
    delivery: { managed, notify },
    harnesses: {
      claude: { remoteControl, ...claude.model },
      codex: harnessSection(issues, "codex", [], harnesses).model,
      pi: harnessSection(issues, "pi", [], harnesses).model,
      "pi-roam": { server, ...piRoam.model },
      vibe: harnessSection(issues, "vibe", [], harnesses).model,
    },
    mode,
    ...(tmuxSessionSuffix === undefined ? {} : { tmuxSessionSuffix }),
  } as LaunchConfig;
}
