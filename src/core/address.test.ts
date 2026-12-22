import { describe, expect, it } from "vitest";

import {
  type AppRoles,
  isMalformedAddress,
  parseAddress,
  resolveRecipient,
  resolveSingleRole,
  resolveTargetList,
  resolveTargets,
  slugProblem,
} from "./address.ts";

const APPS: Record<string, AppRoles> = {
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
  it("parses APP and APP/ROLE only", () => {
    expect(parseAddress("dogs")).toEqual({ app: "dogs", role: null });
    expect(parseAddress("dogs/tech")).toEqual({ app: "dogs", role: "tech" });
    expect(() => parseAddress("dogs/*")).toThrow('role "*" in address dogs/*');
    expect(() => parseAddress("a/b/c")).toThrow("must be APP or APP/ROLE");
    expect(() => parseAddress("Dogs/tech")).toThrow('app ID "Dogs" in address Dogs/tech');
    expect(() => parseAddress("dogs/te ch")).toThrow("contains whitespace");
  });

  it("targets every role of an app for APP and one role for APP/ROLE", () => {
    expect(resolveTargets(APPS, "dogs")).toEqual(["dogs/art", "dogs/tech"]);
    expect(resolveTargets(APPS, "dogs/art")).toEqual(["dogs/art"]);
    expect(resolveTargets(APPS, "delivery-kit")).toEqual(["delivery-kit"]);
    expect(resolveTargetList(APPS, ["dogs/tech", "dogs", "delivery-kit"])).toEqual([
      "dogs/tech",
      "dogs/art",
      "delivery-kit",
    ]);
  });

  it("resolves one recipient, APP of a multi-role app only with defaultRole", () => {
    expect(resolveRecipient(APPS, "dogs/art")).toBe("dogs/art");
    expect(resolveRecipient(APPS, "delivery-kit")).toBe("delivery-kit");
    expect(resolveRecipient(APPS, "dogs", { defaultRole: true })).toBe("dogs/tech");
    expect(resolveRecipient(APPS, "delivery-kit", { defaultRole: true })).toBe("delivery-kit");
    expect(() => resolveRecipient(APPS, "dogs")).toThrow(
      expect.objectContaining({
        kind: "ambiguous",
        message: "address one role as dogs/ROLE or use --default-crew",
      }),
    );
    expect(() => resolveRecipient(APPS, "dogs/art", { defaultRole: true })).toThrow(
      expect.objectContaining({ kind: "malformed" }),
    );
  });

  it("resolves one role from APP/ROLE or a single-role APP", () => {
    expect(resolveSingleRole(APPS, "dogs/art")).toBe("dogs/art");
    expect(resolveSingleRole(APPS, "delivery-kit")).toBe("delivery-kit");
    expect(() => resolveSingleRole(APPS, "dogs")).toThrow(
      "app dogs has several roles; address one as dogs/ROLE",
    );
  });

  it("refuses unknown apps and roles", () => {
    for (const resolve of [resolveTargets, resolveRecipient, resolveSingleRole]) {
      expect(() => resolve(APPS, "nope")).toThrow("unknown app: nope");
      expect(() => resolve(APPS, "dogs/gameplay")).toThrow("app dogs has no role gameplay");
      expect(() => resolve(APPS, "delivery-kit/tech")).toThrow(
        "app delivery-kit has a single role; address it as delivery-kit",
      );
    }
  });

  it("marks a malformed address apart from a well-formed one that names no role", () => {
    const thrown = (value: string) => {
      try {
        resolveSingleRole(APPS, value);
      } catch (error) {
        return error;
      }
      return null;
    };
    for (const value of ["a/b/c", "Dogs", "dogs/*"]) {
      expect(isMalformedAddress(thrown(value)), value).toBe(true);
    }
    for (const value of ["nope", "dogs", "dogs/gameplay", "delivery-kit/tech"]) {
      expect(thrown(value), value).toMatchObject({ kind: "unknown" });
      expect(isMalformedAddress(thrown(value)), value).toBe(false);
    }
  });
});
