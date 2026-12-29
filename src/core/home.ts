import { homedir } from "node:os";
import { isAbsolute } from "node:path";

/** The user's home folder, or `/` for an account without one, as Docker sets it in a container. */
export function homeFolder(): string {
  try {
    const home = homedir();
    return isAbsolute(home) ? home : "/";
  } catch {
    return "/";
  }
}
