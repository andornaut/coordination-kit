// The optional `launch` object of coordination-kit.json: how the root starts and stops sessions and
// the Delivery Kit runner. Each key has a default, which the user's configuration can change.
import {
  checkArray,
  checkBoolean,
  checkEnum,
  checkObject,
  checkRelativePath,
  checkString,
  type Issues,
  type Json,
} from "../validate.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * The model and the reasoning effort of the sessions that the kit creates, and for Claude the effort
 * of every launch. The harness chooses an absent one.
 */
export interface ModelConfig {
  readonly effort?: (typeof EFFORTS)[number];
  readonly model?: string;
}

/** The values that one file sets under `launch`. */
export interface LaunchValues {
  readonly delivery?: Partial<LaunchConfig["delivery"]>;
  readonly harnesses?: {
    readonly [Name in keyof LaunchConfig["harnesses"]]?: Partial<LaunchConfig["harnesses"][Name]>;
  };
  readonly mode?: LaunchConfig["mode"];
}

/** The settings in effect, with the default of each value that no file sets. */
interface LaunchConfig {
  readonly delivery: { readonly managed: boolean; readonly notify: readonly string[] };
  readonly harnesses: {
    readonly claude: ModelConfig & { readonly remoteControl: boolean };
    readonly codex: ModelConfig;
    readonly grok: ModelConfig;
    readonly pi: ModelConfig;
    readonly "pi-roam": ModelConfig & { readonly server: string };
    readonly vibe: ModelConfig;
  };
  readonly mode: "auto" | "bypass";
  /** The file that sets the value, or null for the kit's default. */
  readonly sources: { readonly mode: string | null; readonly remoteControl: string | null };
}

const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The object at `at` with only the keys `optional`, or an empty one when it is absent or invalid.
 */
function section(issues: Issues, at: string, optional: readonly string[], value: unknown): Json {
  return value !== undefined && checkObject(issues, at, { optional, required: [] }, value)
    ? value
    : {};
}

/** Validate the model and the effort that SETTINGS, the object at AT, has. */
function checkModel(issues: Issues, at: string, settings: Json): void {
  if (settings.model !== undefined) {
    checkString(issues, `${at}/model`, null, settings.model);
  }
  if (settings.effort !== undefined) {
    checkEnum(issues, `${at}/effort`, EFFORTS, settings.effort);
  }
}

const REVIEWERS = ["claude", "codex", "pi-roam"] as const;

/** The `review` of a project, or the defaults for it in the user's configuration. */
export interface ReviewSettings extends ModelConfig {
  readonly harness?: (typeof REVIEWERS)[number];
  /** The file that replaces the kit's guidance on what to look for. */
  readonly prompt?: string;
}

/** What a project asks of each of its work items; the user's configuration can ask for nothing. */
export interface Requirement {
  readonly required?: boolean;
}

/** Validate the requirement at AT, an object with the other keys OPTIONAL, and return the object. */
export function checkRequirement(
  issues: Issues,
  at: string,
  optional: readonly string[],
  value: unknown,
): Json & Requirement {
  const settings = section(issues, at, ["required", ...optional], value);
  if (settings.required !== undefined) {
    checkBoolean(issues, `${at}/required`, settings.required);
  }
  return settings;
}

/** Validate the `review` of OWNER at AT and return it, which holds only without an issue. */
export function checkReview(
  issues: Issues,
  at: string,
  value: unknown,
  owner: "project" | "user",
): ReviewSettings & Requirement {
  const keys = ["effort", "harness", "model", "prompt"];
  const review =
    owner === "project"
      ? checkRequirement(issues, at, keys, value)
      : section(issues, at, keys, value);
  if (review.harness === "grok") {
    issues.add(
      `${at}/harness`,
      "grok cannot review: with a Cursor sign-in, Grok Build refuses --json-schema, which the report needs. " +
        `Use one of ${REVIEWERS.join(", ")}`,
    );
  } else if (review.harness !== undefined) {
    checkEnum(issues, `${at}/harness`, REVIEWERS, review.harness);
  }
  if (review.prompt !== undefined) {
    checkRelativePath(issues, `${at}/prompt`, review.prompt);
  }
  checkModel(issues, at, review);
  return review;
}

/** Validate the settings of HARNESS in HARNESSES, its model, effort and the keys OPTIONAL. */
function checkHarness(
  issues: Issues,
  harness: string,
  optional: readonly string[],
  harnesses: Json,
): Json {
  const at = `/launch/harnesses/${harness}`;
  const settings = section(issues, at, ["effort", "model", ...optional], harnesses[harness]);
  checkModel(issues, at, settings);
  return settings;
}

/** Validate the `launch` of OWNER and return the values it sets, which hold only without an issue. */
export function checkLaunch(
  issues: Issues,
  value: unknown,
  owner: "user" | "workspace" = "workspace",
): LaunchValues {
  const at = "/launch";
  const launch = section(issues, at, ["delivery", "harnesses", "mode"], value);
  if (owner === "user" && "delivery" in launch) {
    issues.add(`${at}/delivery`, "describes one workspace; set it in coordination-kit.json");
  }
  const { mode } = launch;
  if (mode !== undefined) {
    checkEnum(issues, `${at}/mode`, ["auto", "bypass"], mode);
  }

  const names = ["claude", "codex", "grok", "pi", "pi-roam", "vibe"];
  const harnesses = section(issues, `${at}/harnesses`, names, launch.harnesses);
  for (const harness of ["codex", "grok", "pi", "vibe"]) {
    checkHarness(issues, harness, [], harnesses);
  }
  const { remoteControl } = checkHarness(issues, "claude", ["remoteControl"], harnesses);
  if (remoteControl !== undefined) {
    checkBoolean(issues, `${at}/harnesses/claude/remoteControl`, remoteControl);
  }
  const { server } = checkHarness(issues, "pi-roam", ["server"], harnesses);
  if (server !== undefined) {
    checkString(issues, `${at}/harnesses/pi-roam/server`, SERVER_NAME, server);
  }

  const { managed, notify } = section(
    issues,
    `${at}/delivery`,
    ["managed", "notify"],
    launch.delivery,
  );
  if (managed !== undefined) {
    checkBoolean(issues, `${at}/delivery/managed`, managed);
  }
  if (
    notify !== undefined &&
    checkArray(issues, `${at}/delivery/notify`, { unique: true }, notify)
  ) {
    notify.forEach((address, index) => {
      checkString(issues, `${at}/delivery/notify/${index}`, null, address);
    });
  }
  return launch as LaunchValues;
}

/**
 * The settings of a workspace whose configuration sets OWN: each value of it, else the USER's
 * default, else that of the kit.
 */
export function launchSettings(
  own: LaunchValues,
  user: { readonly launch: LaunchValues; readonly path: string },
): LaunchConfig {
  const [ownHarnesses, userHarnesses] = [own.harnesses ?? {}, user.launch.harnesses ?? {}];
  const sourceOf = (isSet: (values: LaunchValues) => boolean) =>
    isSet(own) ? "coordination-kit.json" : isSet(user.launch) ? user.path : null;
  return {
    delivery: { managed: false, notify: [], ...own.delivery },
    harnesses: {
      claude: { remoteControl: false, ...userHarnesses.claude, ...ownHarnesses.claude },
      codex: { ...userHarnesses.codex, ...ownHarnesses.codex },
      grok: { ...userHarnesses.grok, ...ownHarnesses.grok },
      pi: { ...userHarnesses.pi, ...ownHarnesses.pi },
      "pi-roam": {
        server: "default",
        ...userHarnesses["pi-roam"],
        ...ownHarnesses["pi-roam"],
      },
      vibe: { ...userHarnesses.vibe, ...ownHarnesses.vibe },
    },
    mode: own.mode ?? user.launch.mode ?? "auto",
    sources: {
      mode: sourceOf(({ mode }) => mode !== undefined),
      remoteControl: sourceOf(({ harnesses }) => harnesses?.claude?.remoteControl !== undefined),
    },
  };
}
