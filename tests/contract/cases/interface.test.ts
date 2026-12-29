// The output fields that interface 6 covers, as docs/reference/commands.md lists them, on the built
// CLI. A field that disappears fails here: raise `coordinationKitInterface` in package.json.
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

const workspace = workspaces();

/** The `fields` that `value` lacks. `NAME[].REST` needs at least one entry and REST in each. */
function missing(value: unknown, fields: readonly string[]): string[] {
  const has = (from: unknown, [name = "", ...rest]: readonly string[]): boolean => {
    const key = name.replace(/\[\]$/u, "");
    if (typeof from !== "object" || from === null || !(key in from)) {
      return false;
    }
    const next = (from as Record<string, unknown>)[key];
    if (key !== name) {
      return Array.isArray(next) && next.length > 0 && next.every((entry) => has(entry, rest));
    }
    return rest.length === 0 || has(next, rest);
  };
  return fields.filter((field) => !has(value, field.split(".")));
}

it("prints every field that interface 6 covers", async () => {
  const ws = workspace();
  /** Run `words` and expect exit `code` and the `fields` of its JSON document. */
  const covers = async (words: string[], fields: string[]) => {
    const result = await execute(bare(ws, ["--format=json", ...words]));
    expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
    const document = JSON.parse(result.stdout) as Record<string, unknown>;
    expect([words, missing(document, ["schema", ...fields])]).toEqual([words, []]);
    return document;
  };
  const manifest = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
    coordinationKitInterface: number;
  };
  expect(await covers(["--version"], ["version"])).toMatchObject({
    interface: manifest.coordinationKitInterface,
  });
  expect(manifest.coordinationKitInterface).toBe(6);
  await covers(
    ["session", "list"],
    ["workspace", "earlierRoots", "projects[].project", "projects[].path"],
  );

  // The sender is no project of the workspace, and PROJECT reaches the default role.
  writeFileSync(join(ws.coordinator, "body.md"), "Start.\n");
  const send = ["msg", "send", "--from", "delivery-kit", "--key", "event:a.b"];
  const to = (address: string) => [...send, "--to", address, "--body-file", "body.md"];
  expect(await covers(to(ws.game), ["duplicate"])).toMatchObject({ duplicate: false });
  expect(await covers([...to(ws.game), "--fyi"], [])).toMatchObject({ duplicate: true });
  const refused = await execute(bare(ws, ["--format=json", ...to("nobody")]));
  expect(refused.code).toBe(3);
  expect(JSON.parse(refused.stderr.trimEnd().split("\n").at(-1)!)).toMatchObject({
    error: "recipient-unknown",
  });
  expect((await execute(bare(ws, ["--format=json", ...send]))).code).toBe(2);
});

it("lists every workspace outside one by the called copy, and records nothing", async () => {
  const ws = workspace();
  const state = join(ws.root, "list-state");
  const env = { ...ws.baseEnv(), XDG_STATE_HOME: state };
  const list = { ...bare(ws, ["session", "list", "--format=json"]), env };
  expect((await execute(list)).code).toBe(0);
  const pinned = join(ws.coordinator, "node_modules/@andornaut/coordination-kit");
  mkdirSync(join(pinned, "dist"), { recursive: true });
  writeFileSync(join(pinned, "package.json"), '{"type":"module"}');
  writeFileSync(join(pinned, "dist/cli.js"), 'console.log("pinned");\nprocess.exitCode = 0;\n');
  expect((await execute(list)).stdout).toBe("pinned\n");
  const records = () =>
    readdirSync(state, { recursive: true, withFileTypes: true }).map(
      ({ name, parentPath }) => [name, statSync(join(parentPath, name)).mtimeMs] as const,
    );
  const before = records();
  const result = await execute({ ...list, cwd: "/" });
  expect(result).toMatchObject({ code: 0, stderr: "" });
  const document = JSON.parse(result.stdout) as Record<string, unknown>;
  const fields = ["workspace", "projects[].project", "projects[].path", "roles[].address"];
  expect(
    missing(
      document,
      fields.map((field) => `workspaces[].${field}`),
    ),
  ).toEqual([]);
  expect(document).toMatchObject({ workspaces: [{ workspace: realpathSync(ws.coordinator) }] });
  expect(records()).toEqual(before);
});
