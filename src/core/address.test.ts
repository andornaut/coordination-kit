import { describe, expect, it } from "vitest";

import {
  type AppCrews,
  isMalformedAddress,
  parseAddress,
  resolveRecipient,
  resolveSingleCrew,
  resolveTargetList,
  resolveTargets,
  slugProblem,
} from "./address.ts";

const APPS: Record<string, AppCrews> = {
  "delivery-kit": { defaultCrew: "delivery-kit", crews: ["delivery-kit"] },
  dogs: { defaultCrew: "dogs/tech", crews: ["dogs/art", "dogs/tech"] },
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
  it("parses APP and APP/CREW only", () => {
    expect(parseAddress("dogs")).toEqual({ app: "dogs", crew: null });
    expect(parseAddress("dogs/tech")).toEqual({ app: "dogs", crew: "tech" });
    expect(() => parseAddress("dogs/*")).toThrow('crew "*" in address dogs/*');
    expect(() => parseAddress("a/b/c")).toThrow("must be APP or APP/CREW");
    expect(() => parseAddress("Dogs/tech")).toThrow('app ID "Dogs" in address Dogs/tech');
    expect(() => parseAddress("dogs/te ch")).toThrow("contains whitespace");
  });

  it("targets every crew of an app for APP and one crew for APP/CREW", () => {
    expect(resolveTargets(APPS, "dogs")).toEqual(["dogs/art", "dogs/tech"]);
    expect(resolveTargets(APPS, "dogs/art")).toEqual(["dogs/art"]);
    expect(resolveTargets(APPS, "delivery-kit")).toEqual(["delivery-kit"]);
    expect(resolveTargetList(APPS, ["dogs/tech", "dogs", "delivery-kit"])).toEqual([
      "dogs/tech",
      "dogs/art",
      "delivery-kit",
    ]);
  });

  it("resolves one recipient, APP of a multi-crew app only with defaultCrew", () => {
    expect(resolveRecipient(APPS, "dogs/art")).toBe("dogs/art");
    expect(resolveRecipient(APPS, "delivery-kit")).toBe("delivery-kit");
    expect(resolveRecipient(APPS, "dogs", { defaultCrew: true })).toBe("dogs/tech");
    expect(resolveRecipient(APPS, "delivery-kit", { defaultCrew: true })).toBe("delivery-kit");
    expect(() => resolveRecipient(APPS, "dogs")).toThrow(
      expect.objectContaining({
        kind: "ambiguous",
        message: "address one crew as dogs/CREW or use --default-crew",
      }),
    );
    expect(() => resolveRecipient(APPS, "dogs/art", { defaultCrew: true })).toThrow(
      expect.objectContaining({ kind: "malformed" }),
    );
  });

  it("resolves one crew from APP/CREW or a single-crew APP", () => {
    expect(resolveSingleCrew(APPS, "dogs/art")).toBe("dogs/art");
    expect(resolveSingleCrew(APPS, "delivery-kit")).toBe("delivery-kit");
    expect(() => resolveSingleCrew(APPS, "dogs")).toThrow(
      "app dogs has several crews; address one as dogs/CREW",
    );
  });

  it("refuses unknown apps and crews", () => {
    for (const resolve of [resolveTargets, resolveRecipient, resolveSingleCrew]) {
      expect(() => resolve(APPS, "nope")).toThrow("unknown app: nope");
      expect(() => resolve(APPS, "dogs/gameplay")).toThrow("app dogs has no crew gameplay");
      expect(() => resolve(APPS, "delivery-kit/tech")).toThrow(
        "app delivery-kit has a single crew; address it as delivery-kit",
      );
    }
  });

  it("marks a malformed address apart from a well-formed one that names no crew", () => {
    const thrown = (value: string) => {
      try {
        resolveSingleCrew(APPS, value);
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
