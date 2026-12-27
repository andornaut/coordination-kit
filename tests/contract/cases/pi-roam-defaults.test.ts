// The Session defaults that the Pi Roam plugin sets, with the real source and a stubbed server.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

type SetDefaults = (
  project: string,
  folder: string,
  change: { model?: object; thinking?: string },
  ctx: unknown,
) => Promise<void>;

const PEER_STUB = `data:text/javascript,${encodeURIComponent(`
export const ThingsList = "things";
export const ThisDevice = { name: "device" };
export const OneThing = "machine";
export const SessionDefaultsKind = { contract: "defaults", name: "defaults" };
export const withTicks = (held, tick) => (held.ticks.includes(tick) ? held : undefined);
`)}`;

function loadSetDefaults(): SetDefaults {
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier.startsWith("@earendil-works/pi-roam/")
        ? { shortCircuit: true, url: PEER_STUB }
        : nextResolve(specifier, context),
  });
  try {
    const path = fileURLToPath(new URL("../../../extensions/pi-roam/defaults.ts", import.meta.url));
    return (createRequire(import.meta.url)(path) as { setDefaults: SetDefaults }).setDefaults;
  } finally {
    hooks.deregister();
  }
}

const setDefaults = loadSetDefaults();
const NOW = { model: "one", provider: "acme", thinking: "low" };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-roam-defaults-")));
  for (const name of ["mine", "other"]) {
    mkdirSync(join(base, name));
    writeFileSync(join(base, name, "coordination-kit.json"), "{}");
  }
});
afterAll(() => rmSync(base, { recursive: true }));

/** Ask for CHANGE in a project with the default MODEL whose folder is that of the workspace HOME. */
async function change(
  wanted: { model?: object; thinking?: string },
  { home = "mine", machine = "here", model = NOW as object | null, fixed = true } = {},
) {
  const setFields = vi.fn(async () => undefined);
  const location = { kind: "folder", location: { folder: join(base, home), machine } };
  const held = { defaults: { value: { location, model } }, setFields, ticks: ["edit"] };
  const followed = { stop: async () => undefined, value: { rows: [{ fixed, thing: "own" }] } };
  const answers: Record<string, unknown> = {
    defaults: held,
    machine: { thing: { value: "here" } },
    things: { list: { watch: async () => followed } },
  };
  const get = vi.fn(async (contract: string) => answers[contract]);
  const failure = await setDefaults("project", join(base, "mine"), wanted, { get }).then(
    () => undefined,
    (error: Error) => error.message,
  );
  expect(get).toHaveBeenCalledWith("things", {
    from: "here",
    kind: "defaults",
    workspace: "project",
  });
  return { failure, written: setFields.mock.calls.map(([fields]: unknown[]) => fields) };
}

const other = { model: "two", provider: "beta" };

it.each([
  ["a model keeps the thinking level", { model: other }, NOW, { ...other, thinking: "low" }],
  ["a model without a level gets medium", { model: other }, null, { ...other, thinking: "medium" }],
  ["an effort keeps the model", { thinking: "high" }, NOW, { ...NOW, thinking: "high" }],
])("%s, and nothing else is written", async (_name, wanted, model, written) => {
  expect(await change(wanted, { model })).toEqual({
    failure: undefined,
    written: [{ model: written }],
  });
});

it("writes nothing when nothing differs", async () => {
  const { thinking, ...model } = NOW;
  expect(await change({ model, thinking })).toEqual({ failure: undefined, written: [] });
});

it.each([
  ["inherited defaults", { fixed: false }, "no Session defaults of its own"],
  ["the project of another workspace", { home: "other" }, "not in the workspace"],
  ["a folder on another machine", { machine: "there" }, "not in the workspace"],
  ["an effort without any model", { model: null }, "no default model"],
])("refuses %s", async (_name, project, reason) => {
  const { failure, written } = await change({ thinking: "high" }, project);
  expect(failure).toContain(reason);
  expect(written).toEqual([]);
});
