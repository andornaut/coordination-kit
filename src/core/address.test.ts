import { describe, expect, it } from "vitest";

import {
  AddressError,
  type AppRoles,
  isMalformedAddress,
  parseAddress,
  resolveAddress,
  resolveAddresses,
  slugProblem,
} from "./address.ts";

const APPS: Record<string, AppRoles> = {
  "delivery-kit": { defaultRole: "delivery-kit", roles: ["delivery-kit"] },
  dogs: { defaultRole: "dogs/tech", roles: ["dogs/art", "dogs/tech"] },
  plain: { defaultRole: null, roles: ["plain/a", "plain/b"] },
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
  it("parses APP, APP/ROLE and, when allowed, APP/*", () => {
    expect(parseAddress("dogs")).toEqual({ app: "dogs", role: null });
    expect(parseAddress("dogs/tech")).toEqual({ app: "dogs", role: "tech" });
    expect(parseAddress("dogs/*", { all: true })).toEqual({ app: "dogs", role: "*" });
    expect(() => parseAddress("dogs/*")).toThrow(AddressError);
    expect(() => parseAddress("a/b/c")).toThrow("must be APP or APP/ROLE");
    expect(() => parseAddress("Dogs/tech")).toThrow('app ID "Dogs" in address Dogs/tech');
    expect(() => parseAddress("dogs/te ch")).toThrow("contains whitespace");
  });

  it("resolves APP to the default role, APP/ROLE to that role and APP/* to every role", () => {
    expect(resolveAddress(APPS, "dogs")).toEqual(["dogs/tech"]);
    expect(resolveAddress(APPS, "dogs/art")).toEqual(["dogs/art"]);
    expect(resolveAddress(APPS, "dogs/*", { all: true })).toEqual(["dogs/art", "dogs/tech"]);
    expect(resolveAddress(APPS, "delivery-kit")).toEqual(["delivery-kit"]);
    expect(resolveAddresses(APPS, ["dogs", "dogs/tech", "delivery-kit"])).toEqual([
      "dogs/tech",
      "delivery-kit",
    ]);
  });

  it("refuses an app with several roles and no default, unknown apps and roles", () => {
    expect(() => resolveAddress(APPS, "plain")).toThrow(
      "app plain has several roles and no defaultRole; address one as plain/ROLE",
    );
    expect(() => resolveAddress(APPS, "nope")).toThrow("unknown app: nope");
    expect(() => resolveAddress(APPS, "dogs/gameplay")).toThrow("app dogs has no role gameplay");
    expect(() => resolveAddress(APPS, "delivery-kit/tech")).toThrow(
      "app delivery-kit has a single role; address it as delivery-kit",
    );
  });

  it("marks a malformed address apart from a well-formed one that names no role", () => {
    const thrown = (value: string) => {
      try {
        resolveAddress(APPS, value);
      } catch (error) {
        return error;
      }
      return null;
    };
    for (const value of ["a/b/c", "Dogs", "dogs/*"]) {
      expect(isMalformedAddress(thrown(value)), value).toBe(true);
    }
    for (const value of ["nope", "plain", "dogs/gameplay", "delivery-kit/tech"]) {
      expect(thrown(value), value).toMatchObject({ kind: "unknown" });
      expect(isMalformedAddress(thrown(value)), value).toBe(false);
    }
  });
});
