// The configuration that the kit gives a Grok window in `GROK_CONFIG`. A second window of a wake joins the
// leader of the first one only with the same model settings. So they are set for both, and a change that the
// user makes in Grok's own file does not part them.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ModelConfig } from "../../core/configuration/launch.ts";
import { isRecord } from "../../core/validate.ts";
import { grokHome } from "./session.ts";

const KEYS = ["default", "default_reasoning_effort"] as const;
type Models = Partial<Record<(typeof KEYS)[number], unknown>>;

/** The KEYS that Grok's own file has as plain strings in `[models]`. */
function savedModels(env: NodeJS.ProcessEnv): Models {
  let text: string;
  try {
    text = readFileSync(join(grokHome(env) ?? "", "config.toml"), "utf8");
  } catch {
    return {};
  }
  const [, section = ""] = /^\s*\[models\][^\n]*\n((?:(?!\s*\[)[^\n]*\n?)*)/mu.exec(text) ?? [];
  return Object.fromEntries(
    KEYS.flatMap((key) => {
      const [, value] =
        new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"\\\\\\n]+)"|'([^'\\n]+)')`, "mu")
          .exec(section)
          ?.filter((part) => part !== undefined) ?? [];
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

/**
 * The `GROK_CONFIG` of a window: that of ENV with the model and the effort that the kit CHOSE, else its own,
 * else those of Grok's file. Empty, which Grok takes as unset, when there is nothing to set or the user
 * names a file in `GROK_CONFIG_PATH`, which a `GROK_CONFIG` would replace. One that is no object of Grok's
 * form stays as it is.
 */
export function grokConfig(env: NodeJS.ProcessEnv, chosen: ModelConfig): string {
  const own = env.GROK_CONFIG ?? "";
  if (own === "" && env.GROK_CONFIG_PATH) {
    return "";
  }
  let config: unknown;
  try {
    config = own === "" ? {} : JSON.parse(own);
  } catch {
    return own;
  }
  if (!isRecord(config) || !(config.models === undefined || isRecord(config.models))) {
    return own;
  }
  const configured = Object.fromEntries(
    Object.entries({
      default: chosen.model,
      default_reasoning_effort: chosen.effort,
    }).filter(([, value]) => value !== undefined),
  );
  const models = { ...savedModels(env), ...config.models, ...configured };
  return Object.keys(models).length === 0 ? own : JSON.stringify({ ...config, models });
}
