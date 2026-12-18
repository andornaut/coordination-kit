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

import { collectStatus } from "../status/collect.ts";
import { buildGraph } from "../work/graph.ts";
import { workStart } from "../work/live.ts";
import { commit, IDS, itemOf, KIT, live, liveFixture, workFile } from "../work/testLive.ts";
import { checkWork, type FindingCode } from "./check.ts";
import { parseFrontMatter } from "./files.ts";

/** A copy of delivery-kit 4.7.0's docs/design and docs/work. */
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

function index(root: string, area: string, rows: readonly string[]): void {
  const directory = join(root, "docs", "work", "index");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${area}.md`),
    ["# Work index", "", "| ID | Title | Link |", "| --- | --- | --- |", ...rows, ""].join("\n"),
  );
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

  it("accepts delivery-kit's own design indexes and work files", () => {
    expect(checkWork(NO_HOST, FIXTURE)).toEqual({
      designAreas: 7,
      findings: [],
      ok: true,
      workItems: 18,
    });
  });

  it("resolves optional area indexes from their own directory without changing either count", () => {
    const root = copy();
    edit(root, "docs/design/runner.md", (text) => text.replace(/^\| dk-0016 .*\n/m, ""));
    index(root, "runner", ["| dk-0016 | Moved | [Task](../dk-0016.md#scope) |"]);

    expect(checkWork(NO_HOST, root)).toEqual({
      designAreas: 7,
      findings: [],
      ok: true,
      workItems: 18,
    });
  });

  it("counts the same direct work file across both layouts and checks its design area", () => {
    const root = copy();
    index(root, "review", ["| dk-0016 | Moved | [Task](../dk-0016.md) |"]);

    const findings = checkWork(NO_HOST, root).findings;
    expect(
      findings.filter(({ code }) => code === "index-duplicate").map(({ path }) => path),
    ).toEqual(["docs/design/runner.md", "docs/work/index/review.md"]);
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: "index-area-mismatch",
        path: "docs/work/index/review.md",
      }),
    );
  });

  it("requires a design document for an optional index and suppresses private row values", () => {
    const root = copy();
    const privatePath = ["", "home", "fixture-person", "project"].join("/");
    const session = "00000000-0000-4000-8000-000000000001";
    index(root, "unknown", [
      `| dk-9990 | Missing | [Task](${privatePath}/dk-9990.md) |`,
      `| ${session} | Mismatched ID | [Task](../dk-0016.md) |`,
      "| dk-9991 | Nested | [Task](unknown.md) |",
    ]);

    const result = checkWork(NO_HOST, root);
    const findings = result.findings.filter(({ path }) => path === "docs/work/index/unknown.md");
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "design-unknown" }),
        expect.objectContaining({ code: "home-path" }),
        expect.objectContaining({ code: "session-uuid" }),
        expect.objectContaining({
          code: "index-link-unresolved",
          message: "link [private text] is outside this repository",
        }),
        expect.objectContaining({
          code: "index-link-unresolved",
          message: "link unknown.md does not name a work item",
        }),
        expect.objectContaining({
          code: "index-id-mismatch",
          message: "row ID [private text] differs from the linked item's id dk-0016",
        }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain(privatePath);
    expect(JSON.stringify(result)).not.toContain(session);
  });

  it("requires every work file to be indexed exactly once, in its own area", () => {
    const root = copy();
    edit(root, "docs/design/review.md", (text) =>
      text
        .replace(/^\| dk-0005 .*\n/m, "")
        .concat("| dk-0003 | Moved | [dk-0003.md](../work/dk-0003.md) |\n"),
    );
    const findings = checkWork(NO_HOST, root).findings;
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "unindexed", path: "docs/work/dk-0005.md" }),
    );
    expect(findings.filter((finding) => finding.code === "index-duplicate")).toHaveLength(2);
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "index-area-mismatch", path: "docs/design/review.md" }),
    );
  });

  it("requires every indexed link to resolve and its row ID to match", () => {
    const root = copy();
    edit(root, "docs/design/runner.md", (text) =>
      text
        .replace("(../work/dk-0016.md)", "(../work/dk-9999.md)")
        .replace("| dk-0017 |", "| dk-0071 |"),
    );
    const findings = checkWork(NO_HOST, root).findings;
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: "index-link-unresolved",
        message: "link ../work/dk-9999.md does not resolve",
        path: "docs/design/runner.md",
      }),
    );
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "index-id-mismatch", path: "docs/design/runner.md" }),
    );
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "unindexed", path: "docs/work/dk-0016.md" }),
    );
  });

  it("accepts index links as this repository's blob URLs and refuses other locations", () => {
    const root = copy();
    const base = "https://github.com/example/fixture-kit/blob/main";
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        repository: { type: "git", url: "git+https://github.com/example/fixture-kit.git" },
      }),
    );
    edit(root, "docs/design/runner.md", (text) =>
      text
        .replace("(../work/dk-0016.md)", `(${base}/docs/work/dk-0016.md)`)
        .replace("(../work/dk-0017.md)", `(${base}/docs/work/dk-9999.md)`),
    );
    edit(root, "docs/design/review.md", (text) =>
      text.replace(
        "(../work/dk-0005.md)",
        "(https://github.com/example/other-kit/blob/main/docs/work/dk-0005.md)",
      ),
    );
    const findings = checkWork(NO_HOST, root).findings;
    expect(findings.map(({ code, message, path }) => ({ code, message, path }))).toEqual([
      {
        code: "index-link-unresolved",
        message:
          "link https://github.com/example/other-kit/blob/main/docs/work/dk-0005.md is outside this repository",
        path: "docs/design/review.md",
      },
      {
        code: "index-link-unresolved",
        message: `link ${base}/docs/work/dk-9999.md does not resolve`,
        path: "docs/design/runner.md",
      },
      {
        code: "unindexed",
        message: "is not listed in any design index table",
        path: "docs/work/dk-0005.md",
      },
      {
        code: "unindexed",
        message: "is not listed in any design index table",
        path: "docs/work/dk-0017.md",
      },
    ]);
  });

  it("resolves index links on the app's default branch", () => {
    const root = copy();
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ repository: "github:example/fixture-kit" }),
    );
    const link = (branch: string) =>
      edit(root, "docs/design/runner.md", (text) =>
        text.replace(
          /\((?:\.\.\/work|https:\/\/[^)]*\/docs\/work)\/dk-0016\.md\)/u,
          `(https://github.com/example/fixture-kit/blob/${branch}/docs/work/dk-0016.md)`,
        ),
      );
    const app = { branch: "trunk", defaultRole: "dk", id: "dk", roles: ["dk"] };
    const unresolved = () =>
      checkWork(NO_HOST, root, app)
        .findings.filter(({ code }) => code === "index-link-unresolved")
        .map(({ path }) => path);
    link("trunk");
    expect(unresolved()).toEqual([]);
    link("main");
    expect(unresolved()).toEqual(["docs/design/runner.md"]);
  });

  it("refuses a blob URL in a repository whose package.json names no GitHub repository", () => {
    const root = copy();
    edit(root, "docs/design/runner.md", (text) =>
      text.replace(
        "(../work/dk-0016.md)",
        "(https://github.com/example/fixture-kit/blob/main/docs/work/dk-0016.md)",
      ),
    );
    expect(codes(root)).toEqual(["index-link-unresolved", "unindexed"]);
  });

  it("requires the front-matter fields, a valid status, a known design and the file's ID", () => {
    const root = copy();
    edit(root, "docs/work/dk-0001.md", (text) =>
      text.replace(
        "title: Accept Claude route targets in inbox snapshot and ack\n",
        "assignee: me\n",
      ),
    );
    edit(root, "docs/work/dk-0002.md", (text) => text.replace("status: done", "status: shipped"));
    edit(root, "docs/work/dk-0003.md", (text) => text.replace(/^design: .*$/m, "design: nowhere"));
    edit(root, "docs/work/dk-0004.md", (text) => text.replace("id: dk-0004", "id: dk-4"));
    edit(root, "docs/work/dk-0006.md", (text) => text.replace(/^---\n/, ""));
    expect(codes(root)).toEqual([
      "index-id-mismatch",
      "field-missing",
      "field-unknown",
      "status-invalid",
      "design-unknown",
      "id-invalid",
      "id-mismatch",
      "front-matter-missing",
    ]);
  });

  it("accepts the three shipment paths and rejects unknown or list values", () => {
    const root = copy();
    for (const [id, shipment] of Object.entries({
      "dk-0001": "source",
      "dk-0002": "release",
      "dk-0003": "deployment",
      "dk-0004": "staging",
      "dk-0005": "[release]",
    })) {
      edit(root, `docs/work/${id}.md`, (text) =>
        text.replace(/^---\n/, `---\nshipment: ${shipment}\n`),
      );
    }
    expect(checkWork(NO_HOST, root).findings).toEqual(
      ["dk-0004", "dk-0005"].map((id) => ({
        code: "field-invalid",
        message: "shipment must be one of source, release, deployment",
        path: `docs/work/${id}.md`,
      })),
    );
  });

  it("accepts an owner and decision lines, and reports malformed ones by line", () => {
    const root = copy();
    edit(root, "docs/work/dk-0002.md", (text) =>
      text.replace(/^design: (.*)$/m, "design: $1\nowner: delivery-kit"),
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
        .replace(/^design: (.*)$/m, "design: $1\nowner: Two Roles")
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
      branch: "main",
      defaultRole: "dk/tech",
      id: "dk",
      roles: ["dk/play_test", "dk/tech"],
    };
    const owners = (...values: string[]) => {
      values.forEach((owner, index) =>
        edit(root, `docs/work/dk-000${index + 2}.md`, (text) =>
          text.replace(/^(?:owner: .*\n)?design: (.*)$/m, `owner: ${owner}\ndesign: $1`),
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
    expect(checkWork(NO_HOST, root, app).findings).toEqual([]);
    expect(owners("tech", "dk/art", "other/tech", "dk")).toEqual([
      {
        code: "field-invalid",
        message: "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
        path: "docs/work/dk-0002.md",
      },
      {
        code: "field-invalid",
        message: "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
        path: "docs/work/dk-0003.md",
      },
      {
        code: "field-invalid",
        message: "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
        path: "docs/work/dk-0004.md",
      },
      {
        code: "field-invalid",
        message: "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
        path: "docs/work/dk-0005.md",
      },
    ]);
    expect(owners("Dk/Tech").map((finding) => finding.message)).toEqual([
      "owner must be an address: APP or APP/ROLE",
      "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
      "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
      "owner must name one role of dk: dk/ROLE, or dk for a single-role app",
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

  it("accepts supersedes as one ID or a list and checks every target", () => {
    const root = copy();
    edit(root, "docs/work/dk-0009.md", (text) =>
      text.replace(/^design: (.*)$/m, "design: $1\nsupersedes: [dk-0001, dk-0404]"),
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
      text.replace(/^design: (.*)$/m, "design: $1\nsupersedes: dk-0404"),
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
    appendFileSync(
      join(root, "docs/design/registry.md"),
      "\n0f8fad5b-d9cb-469f-a165-70867728950e\n",
    );
    appendFileSync(join(root, "docs/work/README.md"), `\n${["", "Users", "x"].join("/")}/notes\n`);
    const findings = checkWork(NO_HOST, root).findings.filter((finding) =>
      ["home-path", "session-uuid"].includes(finding.code),
    );
    expect(findings.map(({ code, path: at }) => [at, code])).toEqual([
      ["docs/design/registry.md", "session-uuid"],
      ["docs/work/README.md", "home-path"],
      ["docs/work/dk-0010.md", "home-path"],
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

  it("reports a repository without docs/work, and every index link it leaves dangling", () => {
    const root = copy();
    rmSync(join(root, "docs", "work"), { recursive: true });
    const found = codes(root);
    expect(found.filter((code) => code === "work-dir-missing")).toHaveLength(1);
    expect(found.filter((code) => code === "index-link-unresolved")).toHaveLength(18);
    expect(found).toHaveLength(19);
  });
});

describe("nested index compatibility", () => {
  it("keeps the work ID set identical for live commands, status and graph", () => {
    const fixture = liveFixture({
      kit: { "sk-0001": workFile("sk-0001", "Direct item", "approved") },
    });
    const decoy = "sk-9999";
    commit(fixture.kit, "Add area index metadata", {
      [`docs/work/index/${decoy}.md`]: workFile(decoy, "Index metadata", "approved"),
    });
    const context = live(fixture, IDS.kit);
    const status = collectStatus({ git: context.git, io: { env: context.env } }, fixture.root, {
      address: KIT,
      audit: false,
      since: null,
      states: [],
    });
    expect(status.items.map(({ id }) => id)).toEqual(["sk-0001"]);
    const graph = buildGraph(context.git, context.apps, null);
    expect(
      [...graph.nodes.values()].filter(({ type }) => type === "work").map(({ id }) => id),
    ).toEqual([`${KIT}:sk-0001`]);
    expect(() => workStart(context, itemOf(context, KIT, decoy))).toThrow("work-file-missing");
    expect(workStart(context, itemOf(context, KIT, "sk-0001")).id).toBe("sk-0001");
  });
});
