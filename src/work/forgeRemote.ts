// The forge a checkout pushes to, read from its remote URL: GitHub on github.com, otherwise GitLab
// (gitlab.com or a self-managed host), with GitLab subgroups kept in the project path.
import type { ForgeProvider } from "../adapters/forge/index.ts";
import type { GitRunner } from "../core/git.ts";
import { StoreError } from "../store/types.ts";

export interface RemoteForge {
  readonly provider: ForgeProvider;
  /** `OWNER/REPO` on GitHub; `GROUP[/SUBGROUP...]/PROJECT` on GitLab. */
  readonly repository: string;
  /** A self-managed GitLab host; absent for github.com and gitlab.com. */
  readonly hostname?: string;
}

const SCP = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/)(.+)$/;

/** Parse an HTTPS, SSH or scp-style remote URL; null when it names no forge project. */
export function parseRemote(url: string): RemoteForge | null {
  let host: string;
  let path: string;
  const scp = SCP.exec(url);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    const parsed = URL.parse(url);
    if (parsed === null || !["https:", "http:", "ssh:", "git+ssh:"].includes(parsed.protocol)) {
      return null;
    }
    host = parsed.protocol.endsWith("ssh:") ? parsed.hostname : parsed.host;
    path = decodeURIComponent(parsed.pathname);
  } else if (scp !== null) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    return null;
  }
  const parts = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "")
    .split("/");
  if (
    host === "" ||
    parts.length < 2 ||
    parts.some((part) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) || part.includes(".."))
  ) {
    return null;
  }
  const lower = host.toLowerCase();
  if (lower === "github.com" || lower === "www.github.com") {
    return parts.length === 2 ? { provider: "github", repository: parts.join("/") } : null;
  }
  return {
    provider: "gitlab",
    repository: parts.join("/"),
    ...(lower === "gitlab.com" ? {} : { hostname: lower }),
  };
}

/**
 * The forge of `remote` in `checkout`, from its configured URL before any `insteadOf` rewrite;
 * `project-forge-unconfigured` when it names none.
 */
export function remoteForge(git: GitRunner, checkout: string, remote: string): RemoteForge {
  let url: string;
  try {
    url = git(checkout, ["config", "--get", `remote.${remote}.url`]).trim();
  } catch {
    throw new StoreError("project-forge-unconfigured");
  }
  const forge = parseRemote(url);
  if (forge === null) {
    throw new StoreError("project-forge-unconfigured");
  }
  return forge;
}
