import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { scratchDirectory } from "../../core/testFixtures.ts";
import { archiveVibe } from "./archive.ts";

const [FIRST, SECOND, UNSAVED] = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-0000000000f${n}`,
) as [string, string, string];

/** An installation of Vibe, linked on the PATH, whose app server records what it gets and ANSWERS. */
function installed(answers: string) {
  const base = scratchDirectory("coordination-kit-vibe-");
  const [bin, real] = [join(base, "bin"), join(base, "tool")];
  for (const directory of [bin, real]) {
    mkdirSync(directory);
  }
  const log = join(base, "log");
  const server = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const { id, method, params } = JSON.parse(line);
  if (id !== undefined) { ${answers} }
});
`;
  writeFileSync(join(base, "package.json"), '{"type":"module"}');
  for (const [name, text] of [
    ["vibe", "#!/bin/sh\n"],
    ["python3", "#!/bin/sh\n"],
    ["vibe-app-server", server],
  ] as const) {
    writeFileSync(join(real, name), text, { mode: 0o755 });
  }
  symlinkSync(join(real, "vibe"), join(bin, "vibe"));
  for (const conversation of [FIRST, SECOND]) {
    const saved = join(base, ".vibe", "logs", "session", "unified", conversation);
    mkdirSync(saved, { recursive: true });
    writeFileSync(join(saved, "meta.json"), "{}");
  }
  const sent = (): unknown[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown)
      : [];
  return { env: { HOME: base, PATH: bin }, sent };
}

const ANSWER = 'console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));';

it("archives each saved conversation through an app server of its own", async () => {
  const { env, sent } = installed(ANSWER);
  await archiveVibe(env, [UNSAVED]);
  expect(sent()).toEqual([]);
  await archiveVibe(env, [FIRST, UNSAVED, SECOND]);
  expect(sent()).toMatchObject([
    { id: 0, method: "initialize" },
    { method: "initialized", params: {} },
    { id: 1, method: "session/archive", params: { archived: true, sessionId: FIRST } },
    { id: 2, method: "session/archive", params: { archived: true, sessionId: SECOND } },
  ]);
});

it.each([
  [
    "a refusal",
    `if (method === "session/archive") {
       console.log(JSON.stringify({ id, error: { code: "conflict", message: "it is open" } }));
     } else { ${ANSWER} }`,
    "it is open",
  ],
  ["an exit of the app server", "process.exit(3);", "exited 3"],
])("says why an archive failed after %s", async (_name, answers, reason) => {
  await expect(archiveVibe(installed(answers).env, [FIRST])).rejects.toThrow(reason);
});

it("refuses without the app server of an installation", async () => {
  const { env } = installed(ANSWER);
  await expect(archiveVibe({ ...env, PATH: "/none" }, [FIRST])).rejects.toThrow("not found");
});
