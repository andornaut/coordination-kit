// Fake external tools for contract cases. Each PATH entry is a shell wrapper that runs
// `node fake-tool.mjs <tool> ...args`. `claude agents` lists no agents. Git authority checks use
// the real git; every other invocation exits 98.
import { spawnSync } from "node:child_process";

const [, , tool, ...args] = process.argv;

const gitArgs = args.slice(4);
if (
  tool === "git" &&
  args[0] === "-c" &&
  args[1] === "core.quotePath=false" &&
  args[2] === "-c" &&
  args[3] === "log.showSignature=false" &&
  (["rev-parse", "check-ignore", "ls-files"].includes(gitArgs[0]) ||
    gitArgs.join(" ") === "config --local --get --default : coordination-kit.crew")
) {
  const PATH = process.env.PATH.split(":").slice(1).join(":");
  process.exit(
    spawnSync("git", args, { env: { ...process.env, PATH }, stdio: "inherit" }).status ?? 98,
  );
}

if (tool !== "claude") {
  process.stderr.write(`fake tool: unmodelled ${tool}\n`);
  process.exit(98);
}
if (args[0] !== "agents") process.exit(2);
process.stdout.write("[]");
