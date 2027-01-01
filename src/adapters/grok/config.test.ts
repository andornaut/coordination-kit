import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { scratchDirectory } from "../../core/testFixtures.ts";
import { grokConfig } from "./config.ts";

const FILE = `default = "elsewhere"
[models] # what to use
# default = "commented"
default = "saved" # mine
  default_reasoning_effort='low'

[models.extra]
default = "other"
`;

function home(text?: string): NodeJS.ProcessEnv {
  const base = scratchDirectory("ck-grok-");
  mkdirSync(join(base, ".grok"));
  if (text !== undefined) {
    writeFileSync(join(base, ".grok", "config.toml"), text);
  }
  return { HOME: base };
}

const models = (env: NodeJS.ProcessEnv, chosen = {}) =>
  (JSON.parse(grokConfig(env, chosen)) as { models: unknown }).models;

it("sets what the kit chose, else what the user's GROK_CONFIG sets, else Grok's own file", () => {
  const env = home(FILE);
  expect(models(env)).toEqual({ default: "saved", default_reasoning_effort: "low" });
  expect(models(env, { model: "chosen" })).toEqual({
    default: "chosen",
    default_reasoning_effort: "low",
  });
  const own = { features: { a: [1] }, models: { default: "own", other: true } };
  const merged = grokConfig({ ...env, GROK_CONFIG: JSON.stringify(own) }, { effort: "high" });
  expect(JSON.parse(merged)).toEqual({
    features: { a: [1] },
    models: { default: "own", default_reasoning_effort: "high", other: true },
  });
});

it("leaves a key out that nothing sets, and everything when there is nothing to set", () => {
  expect(models(home(), { model: "chosen" })).toEqual({ default: "chosen" });
  for (const text of [undefined, "", '[ui]\ndefault = "x"\n', '[models]\ndefault = ""\n']) {
    expect(grokConfig(home(text), {})).toBe("");
  }
  expect(grokConfig({ ...home(), GROK_CONFIG: '{"ui": {}}' }, {})).toBe('{"ui": {}}');
});

it("leaves a configuration of the user as it is that it cannot add to", () => {
  const env = home(FILE);
  for (const own of ["{broken", "[]", "3", '{"models": 3}']) {
    expect(grokConfig({ ...env, GROK_CONFIG: own }, { model: "chosen" })).toBe(own);
  }
  expect(grokConfig({ ...env, GROK_CONFIG_PATH: "/mine.toml" }, { model: "chosen" })).toBe("");
});
