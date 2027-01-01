import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Install an empty CLI of the kit NAME, such as `coordination-kit`, with the empty files that Grok and Vibe
 * start, at ROOT, and return the path of the CLI.
 */
export function installKit(
  root: string,
  name = "coordination-kit",
  version = name === "delivery-kit" ? "0.38.0" : "34.0.0",
  contract = 5,
): string {
  const directory = join(root, "node_modules/@andornaut", name);
  const cli = join(directory, "dist/cli.js");
  mkdirSync(join(directory, "dist"), { recursive: true });
  writeFileSync(cli, "");
  for (const file of ["grok.js", "vibe.js"]) {
    writeFileSync(join(directory, "dist", file), "");
  }
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      name: `@andornaut/${name}`,
      version,
      ...(name === "coordination-kit" ? { coordinationKitInterface: contract } : {}),
      bin: { [name]: "dist/cli.js" },
    }),
  );
  return cli;
}
