// The user's own configuration file on this machine: the folders below which the user trusts every
// directory, folders of commands, and defaults for the `launch` and `review` settings. No command writes it, and no
// workspace or project supplies it.
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { ownText, userConfigFile } from "../../../extensions/pi-roam/root.ts";
import { errorMessage } from "../errors.ts";
import { homeFolder } from "../home.ts";
import {
  checkArray,
  checkBoolean,
  checkObject,
  checkString,
  INVALID_JSON,
  Issues,
} from "../validate.ts";
import { checkLaunch, checkReview, type LaunchValues, type ReviewSettings } from "./launch.ts";

export interface UserConfig {
  /** The file, which can be absent. */
  readonly path: string;
  /** Whether `session start` and `session restart` first update the harnesses that they launch. */
  readonly autoUpdate: boolean;
  readonly launch: LaunchValues;
  /** Defaults for the `review` of the projects that set one. */
  readonly review?: ReviewSettings;
  /** Folders in which commands are looked for before those of PATH. */
  readonly searchPath: readonly string[];
  /** Real paths. A listed folder that does not exist is left out. */
  readonly trustedParents: readonly string[];
}

/** A user configuration file that cannot be used; the message names it and the cause. */
export class UserConfigInvalid extends Error {
  constructor(path: string, cause: string) {
    super(`${path}: ${cause}`);
    this.name = "UserConfigInvalid";
  }
}

/** Whether PATH is strictly below DIRECTORY. Both are real paths. */
const isBelow = (path: string, directory: string): boolean =>
  path !== directory && path.startsWith(directory === "/" ? "/" : `${directory}/`);

function realPathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Validate the trusted parents and return the real paths of those that exist. */
function checkParents(issues: Issues, value: unknown): string[] {
  const at = "/trustedParents";
  if (!checkArray(issues, at, {}, value)) {
    return [];
  }
  const home = realPathOrNull(homeFolder()) ?? resolve(homeFolder());
  return value.flatMap((parent, index) => {
    const own = `${at}/${index}`;
    if (!checkString(issues, own, null, parent)) {
      return [];
    }
    if (!isAbsolute(parent)) {
      issues.add(own, "must be an absolute path");
      return [];
    }
    const real = realPathOrNull(parent);
    const folder = real ?? resolve(parent);
    if (folder === home || isBelow(home, folder)) {
      issues.add(own, "must not be the home folder or one that holds it");
    }
    return real === null ? [] : [real];
  });
}

/** Validate the folders of commands and return them. */
function checkSearchPath(issues: Issues, value: unknown): string[] {
  const at = "/searchPath";
  if (!checkArray(issues, at, {}, value)) {
    return [];
  }
  return value.filter((folder, index): folder is string => {
    const own = `${at}/${index}`;
    if (!checkString(issues, own, null, folder)) {
      return false;
    }
    if (!isAbsolute(folder) || folder.includes(":")) {
      issues.add(own, "must be an absolute path without a colon");
    }
    return true;
  });
}

function parse(path: string, text: string): UserConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(INVALID_JSON.join("; "));
  }
  const issues = new Issues();
  const shape = {
    optional: ["autoUpdate", "launch", "review", "schema", "searchPath", "trustedParents"],
    required: [],
  };
  let config: UserConfig = {
    autoUpdate: true,
    launch: {},
    path,
    searchPath: [],
    trustedParents: [],
  };
  if (checkObject(issues, "", shape, value)) {
    const {
      autoUpdate = true,
      launch,
      review,
      schema = 1,
      searchPath = [],
      trustedParents = [],
    } = value;
    if (schema !== 1) {
      issues.add("/schema", "must be 1");
    }
    config = {
      autoUpdate: checkBoolean(issues, "/autoUpdate", autoUpdate) && autoUpdate,
      launch: checkLaunch(issues, launch, "user"),
      path,
      ...(review === undefined ? {} : { review: checkReview(issues, "/review", review) }),
      searchPath: checkSearchPath(issues, searchPath),
      trustedParents: checkParents(issues, trustedParents),
    };
  }
  if (issues.list.length > 0) {
    throw new Error(issues.list.join("; "));
  }
  return config;
}

/** The configuration of the user, with nothing set when the file is absent; else UserConfigInvalid. */
export function readUserConfig(): UserConfig {
  const path = userConfigFile(homeFolder());
  try {
    return parse(path, ownText(path) ?? "{}");
  } catch (error) {
    throw new UserConfigInvalid(path, errorMessage(error));
  }
}

/** Whether DIRECTORY exists and its real path is strictly below one of PARENTS, real paths. */
export function isBelowParent(directory: string, parents: readonly string[]): boolean {
  const path = realPathOrNull(directory);
  return path !== null && parents.some((parent) => isBelow(path, parent));
}
