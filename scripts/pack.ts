// Build the npm release asset from an exact committed revision in a node container. The host
// writes the committed tree with git archive; the container installs the locked dependencies,
// builds dist/ and packs it. Output: workspace-kit-VERSION.tgz in a new directory.
// Usage: npm run pack -- EXACT_COMMIT_SHA NEW_ABSOLUTE_DIRECTORY
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = "usage: npm run pack -- EXACT_COMMIT_SHA NEW_ABSOLUTE_DIRECTORY";

const PACK = `
  umask 022
  mkdir /tmp/package /tmp/out
  tar -x -f /source.tar -C /tmp/package
  cd /tmp/package
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  npm pack --ignore-scripts --pack-destination /tmp/out
  cp "/tmp/out/andornaut-workspace-kit-$VERSION.tgz" "/out/workspace-kit-$VERSION.tgz"
`;

function capture(command: string, args: readonly string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed`);
  }
  return result.stdout.trim();
}

function main(args: string[]): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const [sha, output] = args;
  if (
    args.length !== 2 ||
    sha === undefined ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    output === undefined ||
    !isAbsolute(output) ||
    existsSync(output)
  ) {
    console.error(USAGE);
    return 2;
  }
  if (capture("git", ["-C", root, "rev-parse", "--verify", `${sha}^{commit}`]) !== sha) {
    return 2;
  }
  const version = capture("git", ["-C", root, "show", `${sha}:VERSION`]);
  const image = `node:${capture("git", ["-C", root, "show", `${sha}:.nvmrc`]).replace(/^v/, "")}`;
  const epoch = capture("git", ["-C", root, "show", "-s", "--format=%ct", sha]);
  const scratch = mkdtempSync(join(tmpdir(), "workspace-kit-pack-"));
  const archive = join(scratch, "source.tar");
  try {
    capture("git", ["-C", root, "archive", "-o", archive, sha]);
    chmodSync(archive, 0o644);
    mkdirSync(output, { recursive: true });
    const uid = String(process.getuid?.() ?? 0);
    const gid = String(process.getgid?.() ?? 0);
    const packed = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--cpus",
        "4",
        "--memory",
        "4g",
        "--user",
        `${uid}:${gid}`,
        "-e",
        "HOME=/tmp",
        "-e",
        `SOURCE_DATE_EPOCH=${epoch}`,
        "-e",
        `VERSION=${version}`,
        "--mount",
        `type=bind,src=${archive},dst=/source.tar,readonly`,
        "--mount",
        `type=bind,src=${output},dst=/out`,
        "-w",
        "/tmp",
        image,
        "sh",
        "-ec",
        PACK,
      ],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    if (packed.status !== 0) {
      return packed.status ?? 1;
    }
    readFileSync(join(output, `workspace-kit-${version}.tgz`));
    console.log(`workspace-kit: workspace-kit-${version}.tgz in ${output}`);
    return 0;
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`workspace-kit: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
