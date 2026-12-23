// The reviewer process of an AI review: one `claude` or `codex` run without tools, in an empty
// scratch folder, that answers the prompt on its standard input with a report of findings.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Harness } from "../registry/schema.ts";
import { failureReason } from "./failure.ts";

export type ReviewHarness = Extract<Harness, "claude" | "codex">;

/** The JSON schema of a reviewer's report. */
const schema = {
  additionalProperties: false,
  properties: {
    findings: {
      items: {
        additionalProperties: false,
        properties: {
          description: { type: "string" },
          evidence: { type: "string" },
          id: { type: "string" },
          location: { type: "string" },
          severity: { enum: ["blocking", "advisory"], type: "string" },
        },
        required: ["id", "severity", "location", "description", "evidence"],
        type: "object",
      },
      type: "array",
    },
  },
  required: ["findings"],
  type: "object",
};

/** A reviewer process failure: `message` is its error code, `reason` its bounded stderr. */
export class ProviderError extends Error {
  readonly reason: string;

  constructor(code: string, reason: string) {
    super(code);
    this.name = "ProviderError";
    this.reason = reason;
  }
}

/** The report of one reviewer run; a run that fails is a `ProviderError`. */
export function runProvider(
  scratchRoot: string,
  harness: ReviewHarness,
  model: string,
  prompt: string,
  env?: NodeJS.ProcessEnv,
): unknown {
  const cwd = mkdtempSync(join(scratchRoot, "ck-ai-review-"));
  try {
    const json = JSON.stringify(schema);
    if (harness === "codex") {
      writeFileSync(join(cwd, "schema.json"), json, { mode: 0o600 });
    }
    const args =
      harness === "codex"
        ? [
            "--ask-for-approval",
            "never",
            "--disable",
            "shell_tool",
            "--disable",
            "plugins",
            "exec",
            "--ephemeral",
            "--ignore-user-config",
            "--ignore-rules",
            "--sandbox",
            "read-only",
            "--skip-git-repo-check",
            "--model",
            model,
            "--output-schema",
            "schema.json",
            "--output-last-message",
            "report.json",
            "-",
          ]
        : [
            "--print",
            "--safe-mode",
            "--no-session-persistence",
            "--tools",
            "",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--permission-mode",
            "dontAsk",
            "--model",
            model,
            "--output-format",
            "json",
            "--json-schema",
            json,
          ];
    const run = spawnSync(harness, args, {
      cwd,
      encoding: "utf8",
      env,
      input: prompt,
      killSignal: "SIGKILL",
      maxBuffer: 2_000_000,
      timeout: 180_000,
    });
    if (run.error || run.status !== 0) {
      const code = (run.error as NodeJS.ErrnoException | undefined)?.code;
      const kind = code === "ENOENT" ? "unavailable" : code === "ETIMEDOUT" ? "timeout" : "failed";
      const stderr = typeof run.stderr === "string" ? run.stderr : "";
      const detail =
        stderr.trim() === ""
          ? run.error === undefined
            ? `${harness} exited with status ${run.status ?? run.signal}`
            : run.error.message
          : stderr;
      throw new ProviderError(`${harness}-${kind}`, failureReason(detail, true));
    }
    if (harness === "codex") {
      return JSON.parse(readFileSync(join(cwd, "report.json"), "utf8")) as unknown;
    }
    const result = JSON.parse(run.stdout) as {
      type?: string;
      subtype?: string;
      is_error?: boolean;
      structured_output?: unknown;
    };
    if (result.type !== "result" || result.subtype !== "success" || result.is_error !== false) {
      throw new ProviderError(
        "claude-failed",
        `claude reported ${result.subtype ?? result.type ?? "no result"}`,
      );
    }
    return result.structured_output;
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}
