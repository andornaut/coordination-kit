import { expect, it } from "vitest";

import { validateConfig } from "./config.ts";
import { launchSettings, type LaunchValues } from "./launch.ts";

const read = (launch: unknown) =>
  validateConfig({ projects: { ada: { path: "." } }, launch, schema: 4 }).launch;
const USER_FILE = "/config.json";
const settings = (own: LaunchValues, user: LaunchValues = {}) =>
  launchSettings(own, { launch: user, path: USER_FILE });

it("gives each absent launch key its default", () => {
  const defaults = {
    delivery: { managed: false, notify: [] },
    harnesses: {
      claude: { remoteControl: false },
      codex: {},
      pi: {},
      "pi-roam": { server: "default" },
      vibe: {},
    },
    mode: "auto",
    sources: { mode: null, remoteControl: null },
  };
  expect(settings({})).toEqual(defaults);
  const empty = { delivery: {}, harnesses: { claude: {}, "pi-roam": {} } };
  expect(settings(read(empty), read(empty))).toEqual(defaults);
  const all = {
    delivery: { managed: true, notify: ["ada"] },
    harnesses: {
      claude: { model: "opus", remoteControl: true },
      codex: { effort: "max", model: "gpt" },
      pi: { model: "anthropic/opus:high" },
      "pi-roam": { model: "opus", server: "games" },
      vibe: { model: "devstral" },
    },
    mode: "bypass",
    tmuxSessionSuffix: "games",
  };
  expect(read(all)).toEqual(all);
  const file = "coordination-kit.json";
  expect(settings(read(all))).toEqual({ ...all, sources: { mode: file, remoteControl: file } });
  expect(validateConfig({ projects: { ada: { path: "." } }, schema: 4 }).launch).toEqual({});
});

it("takes each value from the workspace, else from the user, else from the kit", () => {
  const user: LaunchValues = {
    harnesses: {
      claude: { effort: "high", model: "opus", remoteControl: true },
      codex: { model: "gpt" },
      "pi-roam": { server: "games" },
    },
    mode: "bypass",
  };
  expect(settings({}, user)).toMatchObject({
    ...user,
    sources: { mode: USER_FILE, remoteControl: USER_FILE },
  });
  const own = settings({ harnesses: { claude: { remoteControl: false } }, mode: "auto" }, user);
  expect(own).toMatchObject({
    harnesses: {
      ...user.harnesses,
      claude: { effort: "high", model: "opus", remoteControl: false },
    },
    mode: "auto",
    sources: { mode: "coordination-kit.json", remoteControl: "coordination-kit.json" },
  });
  const model = settings(
    { harnesses: { claude: { model: "sonnet" }, "pi-roam": { effort: "low" } } },
    user,
  );
  expect(model.harnesses).toMatchObject({
    claude: { effort: "high", model: "sonnet", remoteControl: true },
    "pi-roam": { effort: "low", server: "games" },
  });
});

it.each([
  [null, "/launch: must be an object"],
  [{ schema: 7 }, "/launch/schema: unknown key"],
  [{ mode: "full-auto" }, "/launch/mode: must be one of auto, bypass"],
  [{ tmuxSessionSuffix: "my.project" }, "/launch/tmuxSessionSuffix: must match"],
  [{ tmuxSessionSuffix: 4 }, "/launch/tmuxSessionSuffix: must be a non-empty string"],
  [{ harnesses: { gemini: {} } }, "/launch/harnesses/gemini: unknown key"],
  [{ harnesses: { codex: { model: "" } } }, "/launch/harnesses/codex/model: must be a non-empty"],
  [
    { harnesses: { vibe: { effort: "off" } } },
    "/launch/harnesses/vibe/effort: must be one of low, medium, high, xhigh, max",
  ],
  [{ harnesses: { pi: { model: "a\nb" } } }, "/launch/harnesses/pi/model: must not contain"],
  [{ harnesses: { claude: null } }, "/launch/harnesses/claude: must be an object"],
  [{ harnesses: { claude: { mode: "auto" } } }, "/launch/harnesses/claude/mode: unknown key"],
  [
    { harnesses: { claude: { remoteControl: "yes" } } },
    "/launch/harnesses/claude/remoteControl: must be a boolean",
  ],
  [{ harnesses: { "pi-roam": { server: "A b" } } }, "/launch/harnesses/pi-roam/server: must match"],
  [{ delivery: null }, "/launch/delivery: must be an object"],
  [{ delivery: { startup: "x" } }, "/launch/delivery/startup: unknown key"],
  [{ delivery: { managed: "x" } }, "/launch/delivery/managed: must be a boolean"],
  [{ delivery: { notify: ["a", "a"] } }, "/launch/delivery/notify: must not contain duplicates"],
  [{ delivery: { notify: [""] } }, "/launch/delivery/notify/0: must be a non-empty string"],
])("refuses the launch settings %j", (launch, message) => {
  expect(() => read(launch)).toThrow(message);
});
