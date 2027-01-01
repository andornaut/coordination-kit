import { expect, it } from "vitest";

import { GitError } from "../../core/git.ts";
import { authorText, gitAuthor, isAuthor, samePerson } from "./author.ts";

/** A Git runner whose configuration is `config`. */
const configured =
  (config: Record<string, string>) =>
  (_cwd: string, args: readonly string[]): string => {
    const value = config[args.at(-1)!];
    if (value === undefined) {
      throw new GitError("git-failed: ", 1);
    }
    return `${value}\n`;
  };

it("reads the author as bounded single lines and leaves out what is missing or secret", () => {
  const read = (config: Record<string, string>) => gitAuthor(configured(config), "/checkout");
  expect(read({ "user.email": "ada@example.com", "user.name": " Ada  \t Example\u0007" })).toEqual({
    email: "ada@example.com",
    name: "Ada Example\\x07",
  });
  expect(read({ "user.name": "Ada" })).toEqual({ name: "Ada" });
  expect(read({ "user.email": "a".repeat(201), "user.name": `ghp_${"a".repeat(36)}` })).toBe(
    undefined,
  );
  expect(read({})).toBeUndefined();
});

it("accepts only a name and an email as an author", () => {
  expect(isAuthor({ email: "ada@example.com" })).toBe(true);
  expect(isAuthor({ name: `${"a".repeat(199)}\u{1F600}` })).toBe(true);
  for (const value of [
    {},
    null,
    "Ada",
    { name: "" },
    { name: "Ada\nOwner: x" },
    { name: "a".repeat(201) },
    { host: "x", name: "Ada" },
  ]) {
    expect(isAuthor(value)).toBe(false);
  }
});

it("compares people by email, else by name", () => {
  const ada = { email: "ada@example.com", name: "Ada" };
  expect(samePerson(ada, { email: "ADA@example.com", name: "Ada L" })).toBe(true);
  expect(samePerson(ada, { email: "other@example.com", name: "Ada" })).toBe(false);
  expect(samePerson(ada, { name: "Ada" })).toBe(true);
  expect(samePerson(ada, { name: "Grace" })).toBe(false);
  expect(samePerson({ email: "ada@example.com" }, { name: "Ada" })).toBeUndefined();
  expect(samePerson(ada, undefined)).toBeUndefined();
});

it("names a person by email only without a name or beside a namesake", () => {
  const ada = { email: "ada@example.com", name: "Ada" };
  expect(authorText(ada, [{ email: "grace@example.com", name: "Grace" }, undefined])).toBe("Ada");
  expect(authorText(ada, [{ email: "other@example.com", name: "Ada" }])).toBe(
    "Ada <ada@example.com>",
  );
  expect(authorText({ email: "ada@example.com" }, [])).toBe("ada@example.com");
});
