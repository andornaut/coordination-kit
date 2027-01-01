// The reviewer of `work review`: one fresh `claude` or `codex` run without shell or web, in an empty
// scratch folder, or one model call of a Pi Roam server. It reads its prompt on standard input. Its
// report comes only from the channel of the harness for structured output, never from text that it prints.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { roamAnswer, roamCommand, roamError, roamResult, roamSocket } from "../adapters/pi/roam.ts";
import { withoutCaller } from "../adapters/shared/caller.ts";
import {
  launchSettings,
  type ModelConfig,
  type ReviewSettings,
} from "../core/configuration/launch.ts";
import { CONFIG_FILE_NAME, ConfigInvalid, type Layout } from "../core/configuration/layout.ts";
import type { UserConfig } from "../core/configuration/userConfig.ts";
import { isWithin, MAX_REASON, MAX_TEXT } from "../core/limits.ts";
import { GRACE_MS, runWithin } from "../core/runWithin.ts";
import { isRecord } from "../core/validate.ts";
import { secretShape } from "../store/secrets.ts";
import { ReasonedStoreError } from "../store/types.ts";
import type { Finding, WorkReview } from "../store/work-records/work.ts";
import { errorText, failureReason } from "./failure.ts";

const REVIEW_LIMITS = { grace: GRACE_MS, timeout: 15 * 60_000 };
const SOCKET_MS = 30_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
export const MAX_FINDINGS = 50;
const FIELDS = ["id", "location", "condition", "expected", "actual"] as const;

interface ReviewConfig extends ModelConfig {
  readonly harness: NonNullable<ReviewSettings["harness"]>;
  /** The Pi Roam server of the workspace. */
  readonly server: string;
}

/**
 * The reviewer of PROJECT. A model or an effort of the user's `review` counts only for the harness
 * that it names; without one, the settings of the harness for sessions apply.
 */
export function reviewerOf(user: UserConfig, { config }: Layout, project: string): ReviewConfig {
  const own = config.projects[project]?.review ?? {};
  const harness = own.harness ?? user.review?.harness;
  if (harness === undefined) {
    const at = `/projects/${project}/review`;
    throw new ConfigInvalid(CONFIG_FILE_NAME, [
      `${at}: names no harness; set harness to claude, codex or pi-roam here, or in review of ${user.path}`,
    ]);
  }
  const shared: ReviewSettings = user.review?.harness === harness ? user.review : {};
  const { harnesses } = launchSettings(config.launch, user);
  const sessions = harnesses[harness];
  const effort = own.effort ?? shared.effort ?? sessions.effort;
  const model = own.model ?? shared.model ?? sessions.model;
  return {
    harness,
    ...(effort === undefined ? {} : { effort }),
    ...(model === undefined ? {} : { model }),
    server: harnesses["pi-roam"].server,
  };
}

const strings = Object.fromEntries(FIELDS.map((field) => [field, { type: "string" }]));
/** The JSON schema of a report. */
const SCHEMA = {
  additionalProperties: false,
  properties: {
    findings: {
      items: {
        additionalProperties: false,
        properties: { ...strings, severity: { enum: ["blocking", "advisory"], type: "string" } },
        required: [...FIELDS, "severity"],
        type: "object",
      },
      type: "array",
    },
    verdict: { enum: ["pass", "changes-required"], type: "string" },
  },
  required: ["verdict", "findings"],
  type: "object",
};

function failed(reason: string, max?: number): ReasonedStoreError {
  return new ReasonedStoreError("review-failed", failureReason(`no review: ${reason}`, max));
}

function codexArguments({ effort, model }: ReviewConfig): string[] {
  // What reads the machine, reaches out or runs the user's own code. Web search is a setting of its
  // own; Codex has no switch for all of its tools.
  const off = ["shell_tool", "apps", "plugins", "hooks", "browser_use", "computer_use"];
  return [
    ...["--ask-for-approval", "never"],
    ...[...off, "multi_agent"].flatMap((feature) => ["--disable", feature]),
    ...["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules"],
    ...["--sandbox", "read-only", "--skip-git-repo-check"],
    ...(model === undefined ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["-c", `model_reasoning_effort=${effort}`]),
    ...["-c", "web_search=disabled"],
    ...["--output-schema", "schema.json", "--output-last-message", "report.json", "-"],
  ];
}

function claudeArguments({ effort, model }: ReviewConfig): string[] {
  return [
    ...["--print", "--safe-mode", "--no-session-persistence", "--tools", ""],
    ...["--strict-mcp-config", "--disable-slash-commands", "--permission-mode", "dontAsk"],
    ...(model === undefined ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
    ...["--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)],
  ];
}

const tooLate = (harness: string, timeout: number): ReasonedStoreError =>
  failed(`${harness} did not finish in ${timeout / 60_000} minutes`);

/** What the model of the Pi Roam server answered. */
async function roamReport(
  env: NodeJS.ProcessEnv,
  { effort, harness, model, server }: ReviewConfig,
  prompt: string,
  limits: typeof REVIEW_LIMITS,
): Promise<unknown> {
  const request = { model, op: "review", prompt, schema: SCHEMA, thinking: effort };
  try {
    const { args, file, input } = roamCommand(roamSocket(server, env, SOCKET_MS), request);
    const ended = await runWithin(file, args, { env, input, keep: MAX_OUTPUT, ...limits });
    if (ended.late) {
      throw tooLate(harness, limits.timeout);
    }
    return roamResult(server, request.op, roamAnswer(ended)).report;
  } catch (error) {
    // The commands that fix it are longer than other reasons.
    throw error instanceof ReasonedStoreError
      ? error
      : failed(roamError(server, error).message, MAX_REASON);
  }
}

/** What the reviewer answered through its harness's structured output. */
async function answer(
  env: NodeJS.ProcessEnv,
  reviewer: ReviewConfig,
  prompt: string,
  limits: typeof REVIEW_LIMITS,
): Promise<unknown> {
  const { harness } = reviewer;
  const cwd = mkdtempSync(join(tmpdir(), "coordination-kit-review-"));
  try {
    writeFileSync(join(cwd, "schema.json"), JSON.stringify(SCHEMA));
    const args = harness === "codex" ? codexArguments(reviewer) : claudeArguments(reviewer);
    const { late, signal, status, stderr, stdout } = await runWithin(harness, args, {
      cwd,
      env: withoutCaller(env),
      input: prompt,
      keep: MAX_OUTPUT,
      ...limits,
    }).catch((error: unknown) => {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      throw failed(missing ? `install ${harness}, or put it on PATH` : errorText(error));
    });
    if (late) {
      throw tooLate(harness, limits.timeout);
    }
    if (status !== 0) {
      throw failed(`${harness} ended with ${status ?? signal}: ${stderr.trim()}`);
    }
    if (harness === "codex") {
      return JSON.parse(readFileSync(join(cwd, "report.json"), "utf8")) as unknown;
    }
    const result = JSON.parse(stdout) as unknown;
    if (!isRecord(result) || result.subtype !== "success" || result.is_error !== false) {
      throw failed("claude reported an error");
    }
    return result.structured_output;
  } catch (error) {
    throw error instanceof ReasonedStoreError
      ? error
      : failed(`${harness} gave no valid report: ${errorText(error)}`);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

function findingOf(value: unknown): Finding | undefined {
  if (!isRecord(value) || (value.severity !== "blocking" && value.severity !== "advisory")) {
    return undefined;
  }
  const texts = FIELDS.map((field) => [field, value[field]] as const);
  if (!texts.every(([, text]) => typeof text === "string")) {
    return undefined;
  }
  const long = texts.find(([, text]) => !isWithin(text as string, MAX_TEXT));
  if (long !== undefined) {
    throw failed(`the ${long[0]} of a finding has more than ${MAX_TEXT} characters`);
  }
  // A finding may quote a secret of the diff, which the store must not keep.
  const safe = texts.map(([field, text]) => [
    field,
    secretShape(text as string) === null ? text : "(left out: it has the shape of a secret)",
  ]);
  return { ...Object.fromEntries(safe), severity: value.severity } as Finding;
}

/**
 * Run REVIEWER on PROMPT. A run that fails, or whose report is invalid or contradicts itself, is
 * `review-failed`.
 */
export async function runReviewer(
  env: NodeJS.ProcessEnv,
  reviewer: ReviewConfig,
  prompt: string,
  limits = REVIEW_LIMITS,
): Promise<Pick<WorkReview, "verdict" | "findings">> {
  const ask = reviewer.harness === "pi-roam" ? roamReport : answer;
  const report = await ask(env, reviewer, prompt, limits);
  const invalid = failed(`the report of ${reviewer.harness} is invalid`);
  if (!isRecord(report) || !Array.isArray(report.findings)) {
    throw invalid;
  }
  if (report.findings.length > MAX_FINDINGS) {
    throw failed(`the report has more than ${MAX_FINDINGS} findings`);
  }
  const findings = report.findings.map(findingOf).filter((finding) => finding !== undefined);
  const verdict = findings.some(({ severity }) => severity === "blocking")
    ? "changes-required"
    : "pass";
  if (findings.length !== report.findings.length || report.verdict !== verdict) {
    throw invalid;
  }
  return { findings, verdict };
}
