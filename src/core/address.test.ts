import { describe, expect, it } from "vitest";

import {
  isMalformedAddress,
  parseAddress,
  type ProjectRoles,
  resolveRecipient,
  resolveTargetList,
  resolveTargets,
  slugProblem,
} from "./address.ts";

const PROJECTS: Record<string, ProjectRoles> = {
  "delivery-kit": { defaultRole: "delivery-kit", roles: ["delivery-kit"] },
  dogs: { defaultRole: "dogs/tech", roles: ["dogs/art", "dogs/tech"] },
};

const sessions = () => [{ address: "dogs/tech", name: "rex" }];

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
    expect(() => parseAddress("dogs/*")).toThrow('role "*" in address dogs/*');
    expect(() => parseAddress("a/b/c")).toThrow("must be PROJECT or PROJECT/ROLE");
    expect(() => parseAddress("Dogs/tech")).toThrow('project ID "Dogs" in address Dogs/tech');
    expect(() => parseAddress("dogs/te ch")).toThrow("contains whitespace");
  });

  it("targets every role of a project for PROJECT and one role for PROJECT/ROLE", () => {
    expect(resolveTargets(PROJECTS, "dogs", sessions)).toEqual(["dogs/art", "dogs/tech"]);
    expect(resolveTargets(PROJECTS, "dogs/art", sessions)).toEqual(["dogs/art"]);
    expect(resolveTargets(PROJECTS, "delivery-kit", sessions)).toEqual(["delivery-kit"]);
    expect(resolveTargetList(PROJECTS, ["dogs/tech", "dogs", "delivery-kit"], sessions)).toEqual([
      "dogs/tech",
      "dogs/art",
      "delivery-kit",
    ]);
  });

  it("resolves one recipient, PROJECT as the default role of its project", () => {
    expect(resolveRecipient(PROJECTS, "dogs/art", sessions)).toBe("dogs/art");
    expect(resolveRecipient(PROJECTS, "delivery-kit", sessions)).toBe("delivery-kit");
    expect(resolveRecipient(PROJECTS, "dogs", sessions)).toBe("dogs/tech");
    expect(() => resolveRecipient(PROJECTS, "cats", sessions)).toThrow(
      expect.objectContaining({ kind: "unknown" }),
    );
  });

  it("refuses unknown projects and roles", () => {
    for (const resolve of [resolveTargets, resolveRecipient]) {
      expect(() => resolve(PROJECTS, "nope", sessions)).toThrow(
        "there is no project nope; session list prints the addresses",
      );
      expect(() => resolve(PROJECTS, "dogs/gameplay", sessions)).toThrow(
        "project dogs has no role gameplay; it has dogs/art, dogs/tech",
      );
      expect(() => resolve(PROJECTS, "delivery-kit/tech", sessions)).toThrow(
        "project delivery-kit has a single role; address it as delivery-kit",
      );
      expect(() => resolve(PROJECTS, "rex", sessions)).toThrow(
        "rex is a session at dogs/tech: give that address, or --session rex where the command takes it",
      );
    }
  });

  it("marks a malformed address apart from a well-formed one that names no role", () => {
    const thrown = (value: string) => {
      try {
        resolveRecipient(PROJECTS, value, sessions);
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
