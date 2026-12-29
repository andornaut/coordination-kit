// The Session defaults that the Pi Roam plugin sets, and the project of a workspace that moved, with the real source and a stubbed server.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

type MoveProject = (
  projects: readonly string[],
  wanted: { folder: string; from: string; name: string },
  ctx: unknown,
) => Promise<boolean>;
type SetDefaults = (
  project: string,
  folder: string,
  change: { model?: object; thinking?: string },
  ctx: unknown,
) => Promise<void>;

const PEER_STUB = `data:text/javascript,${encodeURIComponent(`
export const ThingsList = "things";
export const Workspace = "workspace";
export const ThisDevice = { name: "device" };
export const OneThing = "machine";
export const SessionDefaultsKind = { contract: "defaults", name: "defaults" };
export const withTicks = (held, tick) => (held.ticks.includes(tick) ? held : undefined);
`)}`;

function loadDefaults(): { moveProject: MoveProject; setDefaults: SetDefaults } {
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier.startsWith("@earendil-works/pi-roam/")
        ? { shortCircuit: true, url: PEER_STUB }
        : nextResolve(specifier, context),
  });
  try {
    const path = fileURLToPath(new URL("../../../extensions/pi-roam/defaults.ts", import.meta.url));
    return createRequire(import.meta.url)(path) as ReturnType<typeof loadDefaults>;
  } finally {
    hooks.deregister();
  }
}

const { moveProject, setDefaults } = loadDefaults();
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

interface Place {
  fixed?: boolean;
  folder: string;
  machine?: string;
}

/** Move the one of PROJECTS, by ID, that has the folder FROM. */
async function follow(projects: Record<string, Place>, from = "/left") {
  const written: unknown[] = [];
  const get = async (contract: string, { workspace = "" }: { workspace?: string }) => {
    const { fixed = true, folder, machine = "here" } = projects[workspace] ?? { folder: "" };
    const location = { kind: "folder", location: { folder, machine } };
    const followed = { stop: async () => undefined, value: { rows: [{ fixed, thing: "own" }] } };
    const write = async (fields: object) => void written.push([workspace, fields]);
    const answers: Record<string, unknown> = {
      defaults: {
        defaults: { value: { location, model: NOW } },
        setFields: write,
        ticks: ["edit"],
      },
      machine: { thing: { value: "here" } },
      things: { list: { watch: async () => followed } },
      workspace: { setName: write, ticks: ["rename"] },
    };
    return answers[contract];
  };
  const wanted = { folder: "/new", from, name: "new" };
  const moved = await moveProject(Object.keys(projects), wanted, { get }).catch(
    (error: Error) => error.message,
  );
  return { moved, written };
}

it("gives the project of a moved workspace its name and folder, and keeps the rest", async () => {
  const location = { kind: "folder", location: { folder: "/new", machine: "here" } };
  expect(await follow({ one: { folder: "/left" }, two: { folder: "/left/below" } })).toEqual({
    moved: true,
    written: [
      ["one", { name: "new" }],
      ["one", { location }],
    ],
  });
});

it.each([
  ["it is done already", { one: { folder: "/new" } }],
  ["its defaults are inherited", { one: { fixed: false, folder: "/left" } }],
  ["it is on another machine", { one: { folder: "/left", machine: "there" } }],
])("changes no project when %s", async (_name, projects) => {
  expect(await follow(projects)).toEqual({ moved: false, written: [] });
});

it("refuses several projects with the folder, and one that is a workspace", async () => {
  expect(await follow({ one: { folder: "/left" }, two: { folder: "/left" } })).toEqual({
    moved: "several projects have the folder /left",
    written: [],
  });
  const mine = join(base, "mine");
  expect(await follow({ one: { folder: mine } }, mine)).toEqual({
    moved: `${mine} is a workspace`,
    written: [],
  });
});
