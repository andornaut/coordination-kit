import { describe, expect, it } from "vitest";

import {
  isMalformedAddress,
  isOneOff,
  isOneOffName,
  itemOf,
  parseAddress,
  type ProjectRoles,
  resolveRecipient,
  resolveTargetList,
  resolveTargets,
  roleOf,
  slugProblem,
} from "./address.ts";

const PROJECTS: Record<string, ProjectRoles> = {
  "delivery-kit": { defaultRole: "delivery-kit", roles: ["delivery-kit"] },
  dogs: { defaultRole: "dogs/tech", roles: ["dogs/art", "dogs/tech"] },
};

describe("slugs", () => {
  it.each([
    ["has/slash", "contains a slash"],
    ["has space", "contains whitespace"],
    ["Upper", "contains an uppercase letter"],
    ["-lead", "starts with a dash or underscore"],
    ["_lead", "starts with a dash or underscore"],
    ["x".repeat(65), "is longer than 64 characters"],
    ["", "is empty"],
    ["dot.ted", "may contain only lowercase letters, digits, dashes and underscores"],
  ])("refuses %j", (value, problem) => {
    expect(slugProblem(value)).toBe(problem);
  });

  it("accepts lowercase letters, digits, dashes and underscores up to 64", () => {
    for (const value of ["a", "a-b_c9", "0x", "x".repeat(64)]) {
      expect(slugProblem(value)).toBeNull();
    }
  });
});

describe("addresses", () => {
  it("parses PROJECT and PROJECT/ROLE only", () => {
    expect(parseAddress("dogs")).toEqual({ project: "dogs", role: null });
    expect(parseAddress("dogs/tech")).toEqual({ project: "dogs", role: "tech" });
    expect(() => parseAddress("dogs/*")).toThrow("address must be PROJECT or PROJECT/ROLE: role");
    expect(() => parseAddress("a/b/c")).toThrow("address must be PROJECT or PROJECT/ROLE");
    expect(() => parseAddress("Dogs/tech")).toThrow(
      "address must be PROJECT or PROJECT/ROLE: project ID contains an uppercase letter",
    );
    expect(() => parseAddress("dogs/te ch")).toThrow("contains whitespace");
    expect(() => parseAddress("DO_NOT_PRINT")).toThrow(
      "address must be PROJECT or PROJECT/ROLE: project ID contains an uppercase letter",
    );
  });

  it("reads a one-off task as a part of its role", () => {
    expect(parseAddress("dogs/task-3")).toEqual({ project: "dogs", oneOff: "task-3", role: null });
    const address = { project: "dogs", oneOff: "task-12", role: "tech" };
    expect(parseAddress("dogs/tech/task-12")).toEqual(address);
    expect(roleOf("dogs/tech/task-12")).toBe("dogs/tech");
    expect([isOneOff("dogs/task-3"), isOneOff("dogs/task-x"), isOneOff("task-3")]).toEqual([
      true,
      false,
      false,
    ]);
    expect(resolveTargets(PROJECTS, "dogs/task-3")).toEqual(["dogs/tech/task-3"]);
    expect(resolveRecipient(PROJECTS, "dogs/art/task-3")).toBe("dogs/art/task-3");
    expect(resolveRecipient(PROJECTS, "delivery-kit/task-1")).toBe("delivery-kit/task-1");
    expect(() => parseAddress("dogs/tech/task-1/task-2")).toThrow("address must be PROJECT");
  });

  it("reads a work ID after an address as a one-off session, and names its item", () => {
    expect(parseAddress("dogs/tech/dogs-0012")).toEqual({
      oneOff: "dogs-0012",
      project: "dogs",
      role: "tech",
    });
    expect(resolveTargets(PROJECTS, "dogs/dogs-0012")).toEqual(["dogs/tech/dogs-0012"]);
    expect(itemOf("dogs/tech/dogs-0012")).toBe("dogs:dogs-0012");
    // `task-N` is a task, whatever its length.
    for (const address of ["dogs/tech", "dogs/tech/task-3", "dogs/tech/task-1000"]) {
      expect(itemOf(address)).toBeUndefined();
    }
    const names = ["task-1", "dogs-0012", "web-2024", "art", "art-2", "art-123", "a_b-0001"];
    expect(names.filter(isOneOffName)).toEqual(["task-1", "dogs-0012", "web-2024"]);
  });

  it("targets every role of a project for PROJECT and one role for PROJECT/ROLE", () => {
    expect(resolveTargets(PROJECTS, "dogs")).toEqual(["dogs/art", "dogs/tech"]);
    expect(resolveTargets(PROJECTS, "dogs/art")).toEqual(["dogs/art"]);
    expect(resolveTargets(PROJECTS, "delivery-kit")).toEqual(["delivery-kit"]);
    expect(resolveTargetList(PROJECTS, ["dogs/tech", "dogs", "delivery-kit"])).toEqual([
      "dogs/tech",
      "dogs/art",
      "delivery-kit",
    ]);
  });

  it("resolves one recipient, PROJECT as the default role of its project", () => {
    expect(resolveRecipient(PROJECTS, "dogs/art")).toBe("dogs/art");
    expect(resolveRecipient(PROJECTS, "delivery-kit")).toBe("delivery-kit");
    expect(resolveRecipient(PROJECTS, "dogs")).toBe("dogs/tech");
    expect(() => resolveRecipient(PROJECTS, "cats")).toThrow(
      expect.objectContaining({ kind: "unknown" }),
    );
  });

  it("refuses unknown projects and roles", () => {
    for (const resolve of [resolveTargets, resolveRecipient]) {
      expect(() => resolve(PROJECTS, "nope")).toThrow(
        "there is no project nope; session list prints the addresses",
      );
      expect(() => resolve(PROJECTS, "dogs/gameplay")).toThrow(
        "project dogs has no role gameplay; it has dogs/art, dogs/tech",
      );
      expect(() => resolve(PROJECTS, "delivery-kit/tech")).toThrow(
        "project delivery-kit has a single role; address it as delivery-kit",
      );
    }
  });

  it("marks a malformed address apart from a well-formed one that names no role", () => {
    const thrown = (value: string) => {
      try {
        resolveRecipient(PROJECTS, value);
      } catch (error) {
        return error;
      }
      return null;
    };
    for (const value of ["a/b/c", "Dogs", "dogs/*"]) {
      expect(isMalformedAddress(thrown(value)), value).toBe(true);
    }
    for (const value of ["nope", "dogs/gameplay", "delivery-kit/tech"]) {
      expect(thrown(value), value).toMatchObject({ kind: "unknown" });
      expect(isMalformedAddress(thrown(value)), value).toBe(false);
    }
  });
});
