import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** Write a coordination-kit.json at ROOT with the settings LAUNCH. */
export function writeSettings(root: string, launch: object = {}): void {
  const config = { apps: { example: { path: "." } }, launch, schema: 3 };
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify(config));
}
