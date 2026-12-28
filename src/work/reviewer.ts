// The reviewer process of `work review`: one fresh `claude` or `codex` run without shell or web, in an
// empty scratch folder, that reads its prompt on standard input. Its report comes only from the
// channel of the harness for structured output, never from text that it prints.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withoutCaller } from "../adapters/shared/caller.ts";
import { launchSettings, type ReviewSettings } from "../core/configuration/launch.ts";
import { CONFIG_FILE_NAME, ConfigInvalid, type Layout } from "../core/configuration/layout.ts";
import type { UserConfig } from "../core/configuration/userConfig.ts";
import { isRecord } from "../core/validate.ts";
import { secretShape } from "../store/secrets.ts";
import { ReasonedStoreError } from "../store/types.ts";
import type { Finding, WorkReview } from "../store/work-records/work.ts";
import { errorText, failureReason } from "./failure.ts";

const REVIEW_TIMEOUT_MS = 15 * 60_000;
export const MAX_FINDINGS = 50;
export const MAX_FIELD = 4000;
const FIELDS = ["id", "location", "condition", "expected", "actual"] as const;

type ReviewConfig = Omit<ReviewSettings, "harness"> & Required<Pick<ReviewSettings, "harness">>;

/**
 * The reviewer of PROJECT. A model or an effort of the user's `review` counts only for the harness
 * that it names; without one, the settings of the harness for sessions apply.
 */
export function reviewerOf(user: UserConfig, { config }: Layout, project: string): ReviewConfig {
  const own = config.projects[project]!.review!;
  const harness = own.harness ?? user.review?.harness;
  if (harness === undefined) {
    const at = `/projects/${project}/review`;
    throw new ConfigInvalid(CONFIG_FILE_NAME, [
      `${at}: names no harness; set harness to claude or codex here, or in review of ${user.path}`,
    ]);
  }
  const shared = user.review?.harness === harness ? user.review : {};
  const sessions = launchSettings(config.launch, user).harnesses[harness];
  const effort = own.effort ?? shared.effort ?? sessions.effort;
  const model = own.model ?? shared.model ?? sessions.model;
  return {
    harness,
    ...(effort === undefined ? {} : { effort }),
    ...(model === undefined ? {} : { model }),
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

function failed(reason: string): ReasonedStoreError {
  return new ReasonedStoreError("review-failed", failureReason(`no review: ${reason}`));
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

/** What the reviewer answered through its harness's structured output. */
function answer(
  env: NodeJS.ProcessEnv,
  reviewer: ReviewConfig,
  prompt: string,
  timeout: number,
): unknown {
  const { harness } = reviewer;
  const cwd = mkdtempSync(join(tmpdir(), "coordination-kit-review-"));
  try {
    writeFileSync(join(cwd, "schema.json"), JSON.stringify(SCHEMA));
    const args = harness === "codex" ? codexArguments(reviewer) : claudeArguments(reviewer);
    const { error, signal, status, stderr, stdout } = spawnSync(harness, args, {
      cwd,
      encoding: "utf8",
      env: withoutCaller(env),
      input: prompt,
      // An npm wrapper of Codex forwards this one to the real process.
      killSignal: "SIGTERM",
      maxBuffer: 64 * 1024 * 1024,
      timeout,
    });
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw failed(`install ${harness}, or put it on PATH`);
    }
    if (code === "ETIMEDOUT") {
      throw failed(`${harness} did not finish in ${timeout / 60_000} minutes`);
    }
    if (error !== undefined || status !== 0) {
      const detail = stderr?.trim() || error?.message || "";
      throw failed(`${harness} ended with ${status ?? signal}: ${detail}`);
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
  const long = texts.find(([, text]) => (text as string).length > MAX_FIELD);
  if (long !== undefined) {
    throw failed(`the ${long[0]} of a finding has more than ${MAX_FIELD} characters`);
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
export function runReviewer(
  env: NodeJS.ProcessEnv,
  reviewer: ReviewConfig,
  prompt: string,
  timeout = REVIEW_TIMEOUT_MS,
): Pick<WorkReview, "verdict" | "findings"> {
  const report = answer(env, reviewer, prompt, timeout);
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
