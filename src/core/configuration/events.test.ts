import { describe, expect, it } from "vitest";

import { ValidationError } from "../validate.ts";
import { validateWorkspaceConfig } from "./layout.ts";
import { validateStandaloneConfig } from "./standalone.ts";

type Json = Record<string, unknown>;

const EVENTS = {
  path: "var/apps/dashboard/bus",
  recipient: "operator",
  workerParents: ["dashboard/tech", "coordinator"],
};

function workspace(events: unknown): Json {
  return {
    apps: {
      dashboard: { events, name: "Dashboard", path: "../dashboard", roles: ["dashboard/tech"] },
    },
    kits: {},
    schema: 1,
    sharedRoles: ["coordinator", "operator"],
    timezone: "UTC",
    wakeMinutes: [],
  };
}

function standalone(events: unknown): Json {
  return { events, project: { id: "dashboard", roles: ["operator"] }, schema: 1 };
}

const VALIDATORS = [
  [
    "workspace",
    "/apps/dashboard/events",
    (events: unknown) => validateWorkspaceConfig(workspace(events)),
  ],
  ["standalone", "/events", (events: unknown) => validateStandaloneConfig(standalone(events))],
] as const;

function issues(validate: (events: unknown) => unknown, events: unknown): readonly string[] {
  try {
    validate(events);
  } catch (error) {
    if (error instanceof ValidationError) {
      return error.issues;
    }
    throw error;
  }
  return [];
}

describe.each(VALIDATORS)("%s events", (_mode, at, validate) => {
  it("accepts a complete source and an absent one", () => {
    expect(issues(validate, EVENTS)).toEqual([]);
    expect(issues(validate, { ...EVENTS, workerParents: [] })).toEqual([]);
    expect(issues(validate, undefined)).toEqual([]);
  });

  it.each([
    ["a missing path", { recipient: "operator", workerParents: [] }, "/path: is required"],
    ["a missing recipient", { path: "bus", workerParents: [] }, "/recipient: is required"],
    [
      "missing workerParents",
      { path: "bus", recipient: "operator" },
      "/workerParents: is required",
    ],
    ["an unknown key", { ...EVENTS, project: "Dashboard" }, "/project: unknown key"],
    ["a malformed recipient", { ...EVENTS, recipient: "Operator Role" }, "/recipient: must match"],
    [
      "a conversation ID recipient",
      { ...EVENTS, recipient: "00000000-0000-4000-8000-000000000001" },
      "/recipient: must be a name",
    ],
    ["a malformed parent", { ...EVENTS, workerParents: ["a/b/c"] }, "/workerParents/0: must match"],
    [
      "repeated parents",
      { ...EVENTS, workerParents: ["operator", "operator"] },
      "/workerParents: must not contain duplicates",
    ],
    [
      "a parent string",
      { ...EVENTS, workerParents: "operator" },
      "/workerParents: must be an array",
    ],
    ["an absolute path", { ...EVENTS, path: "/srv/bus" }, "/path: must be a relative path"],
    ["a home path", { ...EVENTS, path: "~/bus" }, "/path: must be a relative path"],
    ["an escaping path", { ...EVENTS, path: "../runner/bus" }, "/path: must name a directory"],
    ["a hidden escape", { ...EVENTS, path: "var/../../bus" }, "/path: must name a directory"],
    ["the checkout root", { ...EVENTS, path: "var/.." }, "/path: must name a directory"],
    ["an empty path", { ...EVENTS, path: "" }, "/path: must be a non-empty string"],
    ["a non-object", "var/bus", ": must be an object"],
  ])("refuses %s", (_label, events, issue) => {
    const found = issues(validate, events);
    expect(
      found.some((line) => line.startsWith(`${at}${issue}`)),
      found.join("\n"),
    ).toBe(true);
  });
});
