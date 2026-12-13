import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { resumeLock } from "./sessions.mjs";

// Resolve from the target checkout, which may differ from the launcher checkout.
export async function workspaceWakeControl(root, ports) {
  if (ports.wakePaused || ports.setWakePaused)
    return { paused: ports.wakePaused, set: ports.setWakePaused };
  const directory = resolve(root, "node_modules/@andornaut/coordination-kit");
  try {
    const metadata = JSON.parse(
      readFileSync(resolve(directory, "package.json"), "utf8"),
    );
    const entry = metadata.exports?.["./build/shared"]?.import;
    if (
      metadata.name !== "@andornaut/coordination-kit" ||
      typeof entry !== "string" ||
      !entry.startsWith("./")
    )
      return null;
    const file = resolve(directory, entry);
    if (!file.startsWith(`${directory}${sep}`)) return null;
    const { workspaceWakePaused: paused, setWorkspaceWakePaused: set } =
      await import(pathToFileURL(file));
    return typeof paused === "function" && typeof set === "function"
      ? { paused, set }
      : null;
  } catch {
    return null;
  }
}

// Keep the whole start/stop operation outside the narrower session resume lock.
export function withWorkspaceLifecycle(layout, operation) {
  return resumeLock(
    resolve(layout.varDir, "workspace-lifecycle.lock"),
    operation,
  );
}
