// The forge a checkout pushes to, read from its remote URL: a GitHub repository on github.com.
import { ForgeError } from "../adapters/forge/index.ts";
import { GitError, type GitRunner } from "../core/git.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";

export interface RemoteForge {
  readonly provider: "github";
  /** `OWNER/REPO`. */
  readonly repository: string;
}

const SCP = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/)(.+)$/;

/** The host, with the port of HTTP, and the path of an HTTPS, SSH or scp-style URL, else null. */
function addressOf(url: string): { host: string; path: string } | null {
  const scp = SCP.exec(url);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    const parsed = URL.parse(url);
    if (parsed === null || !["https:", "http:", "ssh:", "git+ssh:"].includes(parsed.protocol)) {
      return null;
    }
    const host = parsed.protocol.endsWith("ssh:") ? parsed.hostname : parsed.host;
    return { host, path: parsed.pathname };
  }
  return scp === null ? null : { host: scp[1]!, path: scp[2]! };
}

/** The refusal for a request to the forge that failed; another ERROR stays as it is. */
export function forgeFailed(error: unknown): unknown {
  if (!(error instanceof ForgeError)) {
    return error;
  }
  return error.code === "forge-request-failed"
    ? new ReasonedStoreError(
        error.code,
        "the forge could not be read; check that gh is logged in (gh auth status) and can " +
          "read the repository, then retry",
      )
    : new StoreError(error.code);
}

/** `HOST/PATH` of a remote or web URL, the same for each form of one repository; null for a local path. */
export function repositoryPath(url: string): string | null {
  const address = addressOf(url);
  if (address === null) {
    return null;
  }
  const host = address.host.replace(/^www\.|:\d+$/giu, "");
  return `${host}/${address.path.replace(/^\/+|(?:\.git)?\/*$/gu, "")}`.toLowerCase();
}

/** Parse an HTTPS, SSH or scp-style remote URL; null when it names no GitHub repository. */
export function parseRemote(url: string): RemoteForge | null {
  const address = addressOf(url);
  if (address === null) {
    return null;
  }
  const { host } = address;
  const parts = decodeURIComponent(address.path)
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "")
    .split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) || part.includes(".."))
  ) {
    return null;
  }
  const lower = host.toLowerCase();
  return lower === "github.com" || lower === "www.github.com"
    ? { provider: "github", repository: parts.join("/") }
    : null;
}

/**
 * The forge of `remote` in `checkout`, from its configured URL before any `insteadOf` rewrite;
 * `project-forge-unconfigured` when it names none.
 */
export function remoteForge(git: GitRunner, checkout: string, remote: string): RemoteForge {
  let url: string;
  try {
    url = git(checkout, ["config", "--get", `remote.${remote}.url`]).trim();
  } catch (error) {
    if (error instanceof GitError && error.status === 1) {
      throw new StoreError("project-forge-unconfigured");
    }
    throw error;
  }
  const forge = parseRemote(url);
  if (forge === null) {
    throw new StoreError("project-forge-unconfigured");
  }
  return forge;
}
