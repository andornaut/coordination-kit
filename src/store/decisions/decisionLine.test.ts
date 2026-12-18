import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { appendDecisionLine, decisionLine, fileDecisionNumbers } from "./decisionLine.ts";

const D1 = "- D1 (user, 2026-11-01; answers q-1): First.";
const D2 = "- D2 (user, 2026-11-02; answers q-2): Second.";
const D3 = "- D3 (user, 2026-11-03; answers q-3): Third.";

function file(...lines: string[]): string {
  return ["# Item", "", ...lines].join("\n");
}

function scratch(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "decision-line-")), "ck-0001.md");
  writeFileSync(path, text);
  return path;
}

describe("decisionLine", () => {
  it("formats the UTC date, the question and an optional superseded decision", () => {
    const input = {
      at: "2026-11-25T23:59:00.000Z",
      by: "user",
      n: 4,
      question: "q-palette",
      supersedes: null,
      text: "Warm.",
    };
    expect(decisionLine(input)).toBe("- D4 (user, 2026-11-25; answers q-palette): Warm.");
    expect(decisionLine({ ...input, supersedes: "D2" })).toBe(
      "- D4 (user, 2026-11-25; answers q-palette; supersedes D2): Warm.",
    );
  });
});

describe("fileDecisionNumbers", () => {
  it.each([
    ["a placeholder", file("## Decisions", "", "None yet.", ""), []],
    ["numbered lines in file order", file("## Decisions", "", D2, "Note.", D1, ""), [2, 1]],
    ["lines up to the next section", file("## Decisions", D1, "## Notes", D2), [1]],
    ["a subsection inside the section", file("## Decisions", D1, "### Detail", D3), [1, 3]],
    ["only lines in the D<n> shape", file("## Decisions", "- D0 (x)", "- D1: no", "* D2 ("), []],
  ])("reads %s", (_name, text, numbers) => {
    expect(fileDecisionNumbers(text)).toEqual(numbers);
  });

  it("refuses a file without a Decisions heading", () => {
    expect(() => fileDecisionNumbers(file("## Decision", D1))).toThrow(
      expect.objectContaining({ code: "decisions-section-missing" }),
    );
  });
});

describe("appendDecisionLine", () => {
  it.each([
    [
      "replaces a lone placeholder",
      file("## Decisions", "", "None yet.", ""),
      2,
      D2,
      file("## Decisions", "", D2, ""),
    ],
    [
      "fills an empty section before the next heading",
      file("## Decisions", "## Notes"),
      1,
      D1,
      file("## Decisions", "", D1, "", "## Notes"),
    ],
    [
      "appends after the last line",
      file("## Decisions", "", D1, "", "## Notes", ""),
      2,
      D2,
      file("## Decisions", "", D1, D2, "", "## Notes", ""),
    ],
    [
      "inserts a repaired line before a higher number",
      file("## Decisions", "", D1, D3, ""),
      2,
      D2,
      file("## Decisions", "", D1, D2, D3, ""),
    ],
  ])("%s", (_name, before, n, line, after) => {
    const path = scratch(before);
    expect(appendDecisionLine(path, n, line)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(after);
  });

  it("reports an exact existing line as already applied without writing", () => {
    const text = file("## Decisions", "", D1, "");
    const path = scratch(text);
    expect(appendDecisionLine(path, 1, D1)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  const OTHER = "- D1 (user, 2026-11-01; answers q-1): Other.";
  it.each([
    [
      "a different line with the number",
      file("## Decisions", "", D1, ""),
      OTHER,
      "decision-line-conflict",
    ],
    ["the number used twice", file("## Decisions", "", D1, D1, ""), D1, "decision-line-conflict"],
    ["a missing section", file("## Scope", ""), D1, "decisions-section-missing"],
  ])("refuses %s", (_name, text, line, code) => {
    const path = scratch(text);
    expect(() => appendDecisionLine(path, 1, line)).toThrow(expect.objectContaining({ code }));
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("refuses a symbolic link or a directory as work-file-not-regular", () => {
    const target = scratch(file("## Decisions", ""));
    const link = join(mkdtempSync(join(tmpdir(), "decision-link-")), "ck-0001.md");
    symlinkSync(target, link);
    const directory = join(mkdtempSync(join(tmpdir(), "decision-dir-")), "ck-0001.md");
    mkdirSync(directory);
    for (const path of [link, directory]) {
      expect(() => appendDecisionLine(path, 1, D1)).toThrow(
        expect.objectContaining({ code: "work-file-not-regular" }),
      );
    }
  });
});
