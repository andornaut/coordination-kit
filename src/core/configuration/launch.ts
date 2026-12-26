// The optional `launch` object of coordination-kit.json: how the root starts and stops sessions and
// the Delivery Kit runner. Without it the root starts none.
import {
  checkArray,
  checkBoolean,
  checkEnum,
  checkInteger,
  checkObject,
  checkString,
  type Issues,
  type Json,
} from "../validate.ts";

/** The `launch` object with the default of each absent key. */
export interface LaunchConfig {
  readonly delivery: { readonly managed: boolean; readonly notify: readonly string[] };
  readonly harnesses: {
    readonly claude: { readonly remoteControl: boolean };
    readonly "pi-roam": { readonly server: string };
  };
  readonly mode: "auto" | "bypass";
  readonly stopTimeoutSeconds: number;
  /** Absent, the root's directory name gives it. */
  readonly tmuxSessionSuffix?: string;
}

/** A tmux session name: no `.` or `:`, which tmux targets use. */
export const TMUX_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** The object at `at` with only the keys `optional`, or an empty one when it is absent or invalid. */
function section(issues: Issues, at: string, optional: readonly string[], value: unknown): Json {
  return value !== undefined && checkObject(issues, at, { optional, required: [] }, value)
    ? value
    : {};
}

/** Validate `launch` and return it with its defaults, which hold only without an issue. */
export function checkLaunch(issues: Issues, value: unknown): LaunchConfig {
  const at = "/launch";
  const keys = ["delivery", "harnesses", "mode", "stopTimeoutSeconds", "tmuxSessionSuffix"];
  const launch = section(issues, at, keys, value);
  const { mode = "auto", stopTimeoutSeconds = 60, tmuxSessionSuffix } = launch;
  checkEnum(issues, `${at}/mode`, ["auto", "bypass"], mode);
  checkInteger(issues, `${at}/stopTimeoutSeconds`, { max: 3600, min: 0 }, stopTimeoutSeconds);
  if (tmuxSessionSuffix !== undefined) {
    checkString(issues, `${at}/tmuxSessionSuffix`, TMUX_NAME, tmuxSessionSuffix);
  }

  const { claude, "pi-roam": piRoam } = section(
    issues,
    `${at}/harnesses`,
    ["claude", "pi-roam"],
    launch.harnesses,
  );
  const { remoteControl = false } = section(
    issues,
    `${at}/harnesses/claude`,
    ["remoteControl"],
    claude,
  );
  checkBoolean(issues, `${at}/harnesses/claude/remoteControl`, remoteControl);
  const { server = "default" } = section(issues, `${at}/harnesses/pi-roam`, ["server"], piRoam);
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
    harnesses: { claude: { remoteControl }, "pi-roam": { server } },
    mode,
    stopTimeoutSeconds,
    ...(tmuxSessionSuffix === undefined ? {} : { tmuxSessionSuffix }),
  } as LaunchConfig;
}
