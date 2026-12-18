// Failure text from Git and reviewer processes as a refusal reason: one bounded line without the
// credentials a remote URL may carry.
import { reasonLine } from "../store/types.ts";

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;

/** The message of a thrown value. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `text`, such as a failed process's stderr or a Git error, as a reason line with URL userinfo
 * removed. With `tail`, keeps the end of a long text, where a process reports its final error.
 */
export function failureReason(text: string, tail = false): string {
  const clean = text.replace(URL_USERINFO, "$1").replace(/\s+/gu, " ").trim();
  return reasonLine(tail && clean.length > 260 ? `...${clean.slice(-257)}` : clean);
}
