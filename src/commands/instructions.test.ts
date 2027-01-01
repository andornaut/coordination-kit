import { describe, expect, it } from "vitest";

import { VERSION } from "../core/cli/version.ts";
import { SETUP_INSTRUCTIONS } from "./setupInstructions.ts";
import { type Command, GLOBAL_OPTIONS, SPECS } from "./spec.ts";
import { USE_INSTRUCTIONS } from "./useInstructions.ts";

const COMMANDS = (Object.keys(SPECS) as Command[]).sort((a, b) => b.length - a.length);
const NOUNS = new Set(COMMANDS.map((name) => name.split(" ")[0]));

/**
 * The commands of the kit that a text quotes, without what runs them: what follows
 * `coordination-kit` or its package with a version, and code that starts with a noun of the kit.
 */
function quoted(text: string): string[] {
  const joined = text.replaceAll(/\s*\\\n\s*/gu, " ");
  // A code span may go on in the next line of its paragraph.
  const spans = [...joined.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!);
  const blocks = joined.split("\n").filter((line) => /^ {4,}\S/u.test(line) && !line.includes("`"));
  return [...spans, ...blocks].flatMap((code) => {
    const line = code.replaceAll(/\s+/gu, " ").trim();
    if (line.startsWith("npm view ")) {
      return [];
    }
    const [, run] = /(?:^|\s)(?:\S*\/)?coordination-kit(?:@\S+)? (.+)$/u.exec(line) ?? [];
    return run !== undefined ? [run] : NOUNS.has(line.split(" ")[0]!) ? [line] : [];
  });
}

/** What a quoted command names that the specification does not have, or null. */
function unknownPart(line: string): string | null {
  if (line === "help") {
    return null;
  }
  const command = COMMANDS.find((name) => `${line} `.startsWith(`${name} `));
  if (command === undefined) {
    return line;
  }
  const known = [...Object.keys(SPECS[command].options), ...Object.keys(GLOBAL_OPTIONS)];
  const options = [...line.matchAll(/(?<=\s)--([a-z-]+)/gu)].map((match) => match[1]!);
  return options.find((name) => !known.includes(name)) ?? null;
}

describe("the instructions to use and to set up the kit", () => {
  it.each([
    ["use", USE_INSTRUCTIONS, ["msg send --to ADDRESS --body TEXT", "instructions show setup"]],
    [
      "setup",
      SETUP_INSTRUCTIONS,
      ["init", "init --role build --role review", "session restart --all", "role add PROJECT/ROLE"],
    ],
  ])("quotes in %s only commands and options that exist", (_name, text, some) => {
    const commands = quoted(text);
    expect(commands).toEqual(expect.arrayContaining(some));
    expect(commands.map(unknownPart).filter((part) => part !== null)).toEqual([]);
    // An option that is quoted alone is one of some command.
    const options = COMMANDS.flatMap((name) => Object.keys(SPECS[name].options));
    const alone = [...text.matchAll(/`--([a-z-]+)[^`]*`/gu)].map((match) => match[1]!);
    expect(
      alone.filter((name) => ![...options, ...Object.keys(GLOBAL_OPTIONS)].includes(name)),
    ).toEqual([]);
  });

  it("notices a command and an option that do not exist", () => {
    const text = "Run `npx --no-install coordination-kit session begin` or\n`msg send --at X`.";
    expect(quoted(text).map(unknownPart)).toEqual(["session begin", "at"]);
  });

  it("installs the release of the running copy in setup", () => {
    const release = `@andornaut/coordination-kit@${VERSION}`;
    const commands = [
      `npm install --save-dev --save-exact --ignore-scripts ${release}`,
      `npx --yes --ignore-scripts ${release} init`,
      `npm install --global --ignore-scripts ${release}`,
    ];
    expect(SETUP_INSTRUCTIONS.split("\n").map((line) => line.trim())).toEqual(
      expect.arrayContaining(commands),
    );
    expect(SETUP_INSTRUCTIONS).toContain(`version ${VERSION}.`);
  });
});
