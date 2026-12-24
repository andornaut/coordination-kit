// What public text, such as a work file or a recorded decision, must not hold.

const HOME_PATH = /(?<![\w.-])(?:(?:\/var)?\/(?:home|Users)\/[A-Za-z0-9._-]+|\/root(?=\/))/;
/** The shape of a session ID. */
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

export type PrivateText = "home-path" | "session-uuid" | "host-name";

/**
 * Each kind of private text `value` holds: a home-directory absolute path, a UUID or `hostname`,
 * this machine's host name as the caller read it, matched without case as a whole token: letters,
 * digits, `_` and `-` may not touch it on either side, so `cedar` does not match `cedars`. A host
 * name shorter than three characters, or empty, matches nothing.
 */
export function privateText(hostname: string, value: string): PrivateText[] {
  const host = hostname.toLowerCase();
  return [
    ...(HOME_PATH.test(value) ? (["home-path"] as const) : []),
    ...(UUID.test(value) ? (["session-uuid"] as const) : []),
    ...(host.length >= 3 && hostToken(host).test(value) ? (["host-name"] as const) : []),
  ];
}

/** `host` as a whole token, without case. */
function hostToken(host: string): RegExp {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "i");
}
