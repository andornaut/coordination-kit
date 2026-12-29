// The Session defaults that the Pi Roam plugin sets, and the project of a workspace that moved, with the real source and a stubbed server.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

type MoveProject = (
  projects: readonly { name: string; workspace: string }[],
  wanted: { folder: string; from: string; name: string },
  ctx: unknown,
) => Promise<boolean>;
type FindProject = (
  projects: readonly { name: string; parent: string; workspace: string }[],
  wanted: { folder: string; name: string; pi: string },
  ctx: unknown,
) => Promise<{ workspace: string } | undefined>;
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
export const nearestDefaults = async (workspace, ctx) => ctx.near(workspace);
export const SessionDefaultsKind = { contract: "defaults", name: "defaults" };
export const withTicks = (held, tick) => (held.ticks.includes(tick) ? held : undefined);
`)}`;

function loadDefaults(): {
  findProject: FindProject;
  moveProject: MoveProject;
  setDefaults: SetDefaults;
} {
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

const { findProject, moveProject, setDefaults } = loadDefaults();
const NOW = { model: "one", provider: "acme", thinking: "low" };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-roam-defaults-")));
  mkdirSync(join(base, "plain"));
  for (const name of ["mine", "other"]) {
    mkdirSync(join(base, name));
    writeFileSync(join(base, name, "coordination-kit.json"), "{}");
  }
});
afterAll(() => rmSync(base, { recursive: true }));

it("finds the project of the workspace, not others of the same name", async () => {
  const folders: Record<string, string> = {
    another: "other",
    gone: "gone",
    plain: "plain",
    under: "mine/below",
  };
  const near = async (id: string) => ({
    location: { kind: "folder", location: { folder: join(base, folders[id]!) } },
    model: null,
  });
  const find = async (folder: string, ...ids: string[]) =>
    (
      await findProject(
        ids.map((workspace) => ({ name: "hub", parent: "pi", workspace })),
        { folder: join(base, folder), name: "hub", pi: "pi" },
        { near },
      )
    )?.workspace;
  expect(await find("mine", "plain", "gone", "another", "under")).toBe("under");
  expect(await find("mine", "plain", "gone", "another")).toBeUndefined();
  expect(await find("plain", "plain")).toBeUndefined();
});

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

/** Let the one of PROJECTS, by name, that has the folder FROM follow a workspace to FOLDER. */
async function follow(projects: Record<string, Place>, { folder = "/new", from = "/left" } = {}) {
  const written: unknown[] = [];
  const get = async (contract: string, { workspace = "" }: { workspace?: string }) => {
    const place = projects[workspace] ?? { folder: "" };
    const { fixed = true, machine = "here" } = place;
    const location = { kind: "folder", location: { folder: place.folder, machine } };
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
  const rows = Object.keys(projects).map((name) => ({ name, workspace: name }));
  const found = await moveProject(rows, { folder, from, name: "new" }, { get }).catch(
    (error: Error) => error.message,
  );
  return { found, written };
}

/** What gives the project ID the name and FOLDER, and nothing else. */
const changed = (id: string, folder: string) => ({
  found: true,
  written: [
    [id, { name: "new" }],
    [id, { location: { kind: "folder", location: { folder, machine: "here" } } }],
  ],
});

it("gives the project of a workspace its new folder and name, and keeps the rest", async () => {
  expect(await follow({ one: { folder: "/left" }, two: { folder: "/left/below" } })).toEqual(
    changed("one", "/new"),
  );
  // After a rename the folder is the same, and is a workspace.
  const mine = join(base, "mine");
  expect(await follow({ one: { folder: mine } }, { folder: mine, from: mine })).toEqual(
    changed("one", mine),
  );
});

it.each([
  ["it is done already", { new: { folder: "/new" } }, true],
  ["another name has the folder", { one: { folder: "/new" } }, false],
  ["its defaults are inherited", { one: { fixed: false, folder: "/left" } }, false],
  ["it is on another machine", { one: { folder: "/left", machine: "there" } }, false],
])("changes no project when %s", async (_name, projects, found) => {
  expect(await follow(projects)).toEqual({ found, written: [] });
});

it("refuses several projects with the folder, and a folder that is still a workspace", async () => {
  expect(await follow({ one: { folder: "/left" }, two: { folder: "/left" } })).toEqual({
    found: "several projects have the folder /left",
    written: [],
  });
  const mine = join(base, "mine");
  expect(await follow({ one: { folder: mine } }, { from: mine })).toEqual({
    found: `${mine} is a workspace`,
    written: [],
  });
});
