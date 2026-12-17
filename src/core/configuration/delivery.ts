// Coordination Kit reads the reports section of a game's committed delivery-kit.json, unless the
// app configures its routing roles in coordination-kit.json `events`.
import { readJson } from "../files/durable.ts";
import { checkArray, checkBoolean, checkName, checkObject, isObject, Issues } from "../validate.ts";
import { type GameLayout, gameLayout, type Layout } from "./layout.ts";

export interface ReportsConfig {
  readonly schema: 1;
  readonly reports: {
    /** Legacy display name. Reports use the coordinator's configured game name. */
    readonly project?: string;
    readonly scheduledTicks: boolean;
    /** A registered role key, for example "game-coordinator". */
    readonly recipient: string;
    readonly workerParents: readonly string[];
  };
}

const PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
// A role key: `<game>/<role>` or a shared role name.
const ROLE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}(\/[a-z0-9][a-z0-9-]{0,63})?$/;

function checkReports(issues: Issues, value: unknown): void {
  const shape = {
    optional: ["project"],
    required: ["scheduledTicks", "recipient", "workerParents"],
  };
  if (!checkObject(issues, "/reports", shape, value)) {
    return;
  }
  if (Object.hasOwn(value, "project")) {
    checkName(issues, "/reports/project", PROJECT_PATTERN, value.project);
  }
  checkBoolean(issues, "/reports/scheduledTicks", value.scheduledTicks);
  checkName(issues, "/reports/recipient", ROLE_NAME_PATTERN, value.recipient);
  if (checkArray(issues, "/reports/workerParents", { unique: true }, value.workerParents)) {
    value.workerParents.forEach((parent, index) =>
      checkName(issues, `/reports/workerParents/${index}`, ROLE_NAME_PATTERN, parent),
    );
  }
}

/**
 * Require schema 1 and validated reports. Other sections are optional and passed through unread.
 * Secret-like top-level keys are still rejected.
 */
export function validateReportsConfig(
  value: unknown,
  subject = "delivery-kit.json",
): ReportsConfig {
  const issues = new Issues();
  const optional = isObject(value) ? Object.keys(value) : [];
  if (checkObject(issues, "", { optional, required: ["schema", "reports"] }, value)) {
    if (value.schema !== 1) {
      issues.add("/schema", "must be 1");
    }
    checkReports(issues, value.reports);
  }
  issues.throwIfAny(subject);
  return value as unknown as ReportsConfig;
}

export function loadReportsConfig(path: string): ReportsConfig {
  return validateReportsConfig(readJson(path), path);
}

/** The routing roles an app's events and reviews use. */
export type ReportRoles = Pick<ReportsConfig["reports"], "recipient" | "workerParents">;

/**
 * The app's configured `events` roles, else its delivery-kit.json reports. With `events`
 * configured, delivery-kit.json is not read.
 */
export function appReportRoles(game: GameLayout): ReportRoles {
  return game.events ?? loadReportsConfig(game.configFile).reports;
}

/** Every role name the configuration addresses, for resolution against the registry. */
export function addressedRoles(config: { readonly reports: ReportRoles }): string[] {
  return [...new Set([config.reports.recipient, ...config.reports.workerParents])];
}

/** The routing recipient of each of `games`, each role once, in the order given. */
export function gameRecipients(layout: Layout, games: readonly string[]): string[] {
  const recipients = games.map((game) => appReportRoles(gameLayout(layout, game)).recipient);
  return [...new Set(recipients)];
}
