// Failure text from Git processes as a refusal reason: one bounded line without the
// credentials a remote URL may carry.
import { reasonLine } from "../store/types.ts";

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;

/** The message of a thrown value. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `text`, such as a failed process's stderr or a Git error, as a reason line of at most `max`
 * characters with URL userinfo removed.
 */
export function failureReason(text: string, max?: number): string {
  return reasonLine(text.replace(URL_USERINFO, "$1"), max);
}
