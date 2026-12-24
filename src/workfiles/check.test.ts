import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { collectInventory } from "../status/inventory.ts";
import { workTake } from "../work/live.ts";
import { commit, IDS, itemOf, KIT, live, liveFixture, workFile } from "../work/testLive.ts";
import { checkSummaries, checkWork, type FindingCode } from "./check.ts";
import { parseFrontMatter } from "./files.ts";

/** delivery-kit 4.7.0's docs/work. */
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "delivery-kit");
/** No host name: the host-name rule matches nothing. */
const NO_HOST = "";

function copy(): string {
  const root = mkdtempSync(join(tmpdir(), "work-check-"));
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

function edit(root: string, path: string, change: (text: string) => string): void {
  const file = join(root, path);
  writeFileSync(file, change(readFileSync(file, "utf8")));
}

function codes(root: string): FindingCode[] {
  return checkWork(NO_HOST, root).findings.map((finding) => finding.code);
}

describe("parseFrontMatter", () => {
  it("reads scalars and inline lists and names malformed lines", () => {
    expect(
      parseFrontMatter("---\nid: ck-0001\nrelated: [ck-0002, ck-0003]\nempty: []\n---\n"),
    ).toEqual({
      fields: { empty: [], id: "ck-0001", related: ["ck-0002", "ck-0003"] },
      malformed: [],
      problems: [],
    });
    expect(parseFrontMatter("# Title\n")).toBeNull();
    expect(parseFrontMatter("---\nid ck-0001\nid: a\nid: b\nrelated: [a\n---\n")?.problems).toEqual(
      [
        'line 2: expected "key: value"',
        "line 4: id is repeated",
        "line 5: unterminated list for related",
      ],
    );
    expect(parseFrontMatter("---\nid: a\n")?.problems).toEqual([
      "front matter is not closed with ---",
    ]);
    // `work close` finds the released commit by the unquoted status line.
    for (const quoted of ['"done"', "'done'"]) {
      expect(parseFrontMatter(`---\nid: a\nstatus: ${quoted}\n---\n`)).toEqual({
        fields: { id: "a" },
        malformed: ["status"],
        problems: ["line 3: status must not be quoted: write status: done"],
      });
    }
    expect(parseFrontMatter('---\ntitle: "Quoted"\nstatus: done\n---\n')?.problems).toEqual([]);
  });
});

describe("checkWork", () => {
  it("accepts scalar AI review overrides and refuses invalid values", () => {
    const root = copy();
    const file = "docs/work/dk-0001.md";
    try {
      edit(root, file, (text) => text.replace("---\n", "---\nai-review: required\n"));
      expect(checkWork(NO_HOST, root).ok).toBe(true);
      edit(root, file, (text) => text.replace("ai-review: required", "ai-review: off"));
      expect(checkWork(NO_HOST, root).ok).toBe(true);
      edit(root, file, (text) => text.replace("ai-review: off", "ai-review: [off]"));
      expect(checkWork(NO_HOST, root).findings).toContainEqual({
        code: "field-invalid",
        message: "ai-review must be required or off",
        path: file,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts delivery-kit's own work files", () => {
    expect(checkWork(NO_HOST, FIXTURE)).toEqual({
      findings: [],
      ok: true,
      workItems: 18,
    });
  });

  it("requires the front-matter fields, a valid status and the file's ID", () => {
    const root = copy();
    edit(root, "docs/work/dk-0001.md", (text) =>
      text.replace(
        "title: Accept Claude route targets in inbox snapshot and ack\n",
        "assignee: me\n",
      ),
    );
    edit(root, "docs/work/dk-0002.md", (text) => text.replace("status: done", "status: shipped"));
    edit(root, "docs/work/dk-0003.md", (text) => text.replace(/^---\n/, "---\ndesign: runner\n"));
    edit(root, "docs/work/dk-0004.md", (text) => text.replace("id: dk-0004", "id: dk-4"));
    edit(root, "docs/work/dk-0006.md", (text) => text.replace(/^---\n/, ""));
    expect(codes(root)).toEqual([
      "field-missing",
      "field-unknown",
      "status-invalid",
      "field-unknown",
      "id-invalid",
      "id-mismatch",
      "front-matter-missing",
    ]);
  });

  it("reports a quoted status once, as an invalid line", () => {
    const root = copy();
    edit(root, "docs/work/dk-0002.md", (text) => text.replace("status: done", 'status: "done"'));
    expect(codes(root)).toEqual(["front-matter-invalid"]);
  });

  it("reports the retired shipment and design fields as unknown", () => {
    const root = copy();
    edit(root, "docs/work/dk-0001.md", (text) =>
      text.replace(/^---\n/, "---\nshipment: source\ndesign: review\n"),
    );
    expect(checkWork(NO_HOST, root).findings).toEqual([
      {
        code: "field-unknown",
        message: "design is not a work-file field",
        path: "docs/work/dk-0001.md",
      },
      {
        code: "field-unknown",
        message: "shipment is not a work-file field",
        path: "docs/work/dk-0001.md",
      },
    ]);
  });

  it("accepts an owner and decision lines, and reports malformed ones by line", () => {
    const root = copy();
    edit(root, "docs/work/dk-0002.md", (text) =>
      text.replace(/^status: (.*)$/m, "status: $1\ncrew: delivery-kit"),
    );
    const decisions = [
      "",
      "## Decisions",
      "",
      "- D1 (user, 2026-11-18): Keep the queue.",
      "- D2 (user, 2026-11-19; answers q-delivery-kit-3; supersedes D1): Use the store.",
      "- D3 (game-coordinator, 2026-11-19; supersedes dk-0001/D1): Follow the policy.",
      "- Prose that is not a decision.",
      "",
    ].join("\n");
    edit(root, "docs/work/dk-0003.md", (text) => `${text}${decisions}`);
    expect(checkWork(NO_HOST, root)).toMatchObject({ findings: [], ok: true });
    edit(root, "docs/work/dk-0004.md", (text) =>
      text
        .replace(/^status: (.*)$/m, "status: $1\ncrew: Two Crews")
        .concat(
          [
            "",
            "## Decisions",
            "",
            "- D1 (user, 2026-11-18) Missing colon.",
            "- D2 (user, 2026-02-30): Not a date.",
            "- D3 (user, 2026-11-18; supersedes D9): Unknown target.",
            "- D3 (user, 2026-11-18): Repeated.",
            "",
          ].join("\n"),
        ),
    );
    const findings = checkWork(NO_HOST, root).findings.filter(
      (f) => f.path === "docs/work/dk-0004.md",
    );
    expect(findings.map((finding) => finding.code)).toEqual([
      "field-invalid",
      "decision-invalid",
      "decision-invalid",
      "decision-invalid",
      "decision-invalid",
    ]);
    expect(findings.filter((f) => f.code === "decision-invalid").every((f) => f.line! > 0)).toBe(
      true,
    );
  });

  it("takes owner as an address of the app, with underscores in slugs", () => {
    const root = copy();
    const app = {
      defaultCrew: "dk/tech",
      id: "dk",
      crews: ["dk/play_test", "dk/tech"],
    };
    const owners = (...values: string[]) => {
      values.forEach((owner, index) =>
        edit(root, `docs/work/dk-000${index + 2}.md`, (text) =>
          text.replace(/^status: (.*)\n(?:crew: .*\n)?/m, `status: $1\ncrew: ${owner}\n`),
        ),
      );
      return checkWork(NO_HOST, root, app).findings.filter(
        (finding) => finding.code === "field-invalid",
      );
    };
    expect(owners("dk/tech", "dk/play_test")).toEqual([]);
    edit(root, "docs/work/dk-0003.md", (text) =>
      text.concat("\n## Decisions\n\n- D1 (dk/play_test, 2026-11-18): Keep it.\n"),
    );
    expect(
      checkWork(NO_HOST, root, app).findings.filter(({ path }) => path === "docs/work/dk-0003.md"),
    ).toEqual([]);
    expect(owners("tech", "dk/art", "other/tech", "dk")).toEqual([
      {
        code: "field-invalid",
        message: "crew must name one crew of dk: dk/CREW, or dk for its default crew",
        path: "docs/work/dk-0002.md",
      },
      {
        code: "field-invalid",
        message: "crew must name one crew of dk: dk/CREW, or dk for its default crew",
        path: "docs/work/dk-0003.md",
      },
      {
        code: "field-invalid",
        message: "crew must name one crew of dk: dk/CREW, or dk for its default crew",
        path: "docs/work/dk-0004.md",
      },
    ]);
    expect(owners("Dk/Tech").map((finding) => finding.message)).toEqual([
      "crew must be an address: APP or APP/CREW",
      "crew must name one crew of dk: dk/CREW, or dk for its default crew",
      "crew must name one crew of dk: dk/CREW, or dk for its default crew",
    ]);
  });

  it("accepts an approved line on any item but never requires it", () => {
    const root = copy();
    edit(root, "docs/work/dk-0002.md", (text) => text.replace(/^approved: .*\n/m, ""));
    edit(root, "docs/work/dk-0003.md", (text) => text.replace(/^status: .*$/m, "status: proposed"));
    expect(checkWork(NO_HOST, root)).toMatchObject({ findings: [], ok: true });
    edit(root, "docs/work/dk-0003.md", (text) => text.replace(/^approved: .*$/m, "approved: "));
    expect(checkWork(NO_HOST, root).findings).toEqual([
      {
        code: "field-invalid",
        message: "approved must be a non-empty value",
        path: "docs/work/dk-0003.md",
      },
    ]);
  });

  it("checks every supersedes target and refuses an empty list", () => {
    const root = copy();
    edit(root, "docs/work/dk-0009.md", (text) =>
      text.replace(/^status: (.*)$/m, "status: $1\nsupersedes: [dk-0001, dk-0404]"),
    );
    expect(checkWork(NO_HOST, root).findings).toEqual([
      {
        code: "supersedes-missing",
        message: "supersedes dk-0404, which is not a work item",
        path: "docs/work/dk-0009.md",
      },
    ]);
    edit(root, "docs/work/dk-0009.md", (text) =>
      text.replace("supersedes: [dk-0001, dk-0404]", "supersedes: [dk-0001, dk-0002]"),
    );
    expect(checkWork(NO_HOST, root)).toMatchObject({ findings: [], ok: true });
    edit(root, "docs/work/dk-0009.md", (text) =>
      text.replace("supersedes: [dk-0001, dk-0002]", "supersedes: []"),
    );
    expect(checkWork(NO_HOST, root).findings).toContainEqual({
      code: "field-invalid",
      message: "supersedes must be an ID or a list of IDs",
      path: "docs/work/dk-0009.md",
    });
  });

  it("requires unique IDs and existing supersedes targets", () => {
    const root = copy();
    edit(root, "docs/work/dk-0008.md", (text) => text.replace("id: dk-0008", "id: dk-0007"));
    edit(root, "docs/work/dk-0009.md", (text) =>
      text.replace(/^status: (.*)$/m, "status: $1\nsupersedes: dk-0404"),
    );
    const findings = checkWork(NO_HOST, root).findings;
    expect(
      findings.filter((finding) => finding.code === "id-duplicate").map((f) => f.path),
    ).toEqual(["docs/work/dk-0007.md", "docs/work/dk-0008.md"]);
    expect(findings).toContainEqual({
      code: "supersedes-missing",
      message: "supersedes dk-0404, which is not a work item",
      path: "docs/work/dk-0009.md",
    });
  });

  it("finds home-directory paths and session UUIDs without echoing them", () => {
    const root = copy();
    const path = ["", "home", "someone", "src"].join("/");
    appendFileSync(join(root, "docs/work/dk-0010.md"), `\nSee ${path}.\n`);
    appendFileSync(join(root, "docs/work/dk-0011.md"), "\n0f8fad5b-d9cb-469f-a165-70867728950e\n");
    appendFileSync(join(root, "docs/work/README.md"), `\n${["", "Users", "x"].join("/")}/notes\n`);
    appendFileSync(
      join(root, "docs/work/dk-0012.md"),
      `\nSee src${path} and example.com${path}.\n`,
    );
    appendFileSync(join(root, "docs/work/dk-0013.md"), `\nSee /var${path}.\n`);
    const findings = checkWork(NO_HOST, root).findings.filter((finding) =>
      ["home-path", "session-uuid"].includes(finding.code),
    );
    expect(findings.map(({ code, path: at }) => [at, code])).toEqual([
      ["docs/work/README.md", "home-path"],
      ["docs/work/dk-0010.md", "home-path"],
      ["docs/work/dk-0011.md", "session-uuid"],
      ["docs/work/dk-0013.md", "home-path"],
    ]);
    expect(JSON.stringify(findings)).not.toContain("someone");
  });

  it("finds this machine's host name, as questions refuse it", () => {
    const root = copy();
    appendFileSync(join(root, "docs/work/dk-0010.md"), "\nRan on Build-Host-7.\n");
    const findings = checkWork("build-host-7", root).findings;
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "host-name", path: "docs/work/dk-0010.md" }),
    );
    expect(JSON.stringify(findings)).not.toContain("uild-");
    expect(checkWork(NO_HOST, root).findings.map(({ code }) => code)).not.toContain("host-name");
  });

  it("finds private text in the summaries and their index", () => {
    const root = copy();
    const path = ["", "home", "someone", "src"].join("/");
    mkdirSync(join(root, "docs", "summaries"));
    writeFileSync(join(root, "docs/summaries/README.md"), `See ${path}.\n`);
    writeFileSync(join(root, "docs/summaries/rules.md"), "Ran on Build-Host-7.\n");
    const findings = checkSummaries("build-host-7", { maxFileKB: 10, maxTotalKB: 100 }, root);
    expect(
      findings
        .filter(({ code }) => ["home-path", "host-name"].includes(code))
        .map(({ code, path: at }) => [at, code]),
    ).toEqual([
      ["docs/summaries/README.md", "home-path"],
      ["docs/summaries/rules.md", "host-name"],
    ]);
  });

  it("reports a repository without docs/work, unless summaries cover its work", () => {
    const root = copy();
    rmSync(join(root, "docs", "work"), { recursive: true });
    expect(codes(root)).toEqual(["work-files-missing"]);
    mkdirSync(join(root, "docs", "summaries"));
    writeFileSync(join(root, "docs/summaries/README.md"), "---\ncovers: dk-0001\n---\n");
    expect(codes(root)).toEqual([]);
  });
});

describe("files below docs/work", () => {
  it("keeps the work ID set identical for live commands and work list", async () => {
    const fixture = liveFixture({
      kit: { "sk-0001": workFile("sk-0001", "Direct item", "approved") },
    });
    const decoy = "sk-9999";
    commit(fixture.kit, "Add area index metadata", {
      [`docs/work/index/${decoy}.md`]: workFile(decoy, "Index metadata", "approved"),
    });
    const context = live(fixture, IDS.kit);
    const status = collectInventory(context.git, fixture.root);
    expect(status.items.filter(({ app }) => app === KIT).map(({ id }) => id)).toEqual(["sk-0001"]);
    await expect(workTake(context, itemOf(context, KIT, decoy))).rejects.toThrow(
      "work-file-missing",
    );
    expect((await workTake(context, itemOf(context, KIT, "sk-0001"))).id).toBe("sk-0001");
  });
});
