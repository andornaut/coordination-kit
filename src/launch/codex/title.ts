import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";

const PREFIX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{5}\.\.\.$/;
const SEPARATOR = " | ";
/** Codex 0.179 emits an unnamed thread's full ID and a 29-character ID prefix. */
export function codexTitle(title: string | undefined): { label: string; prefix: string } | null {
  if (!title) {
    return null;
  }
  const split = title.lastIndexOf(SEPARATOR);
  if (split <= 0) {
    return null;
  }
  const label = title.slice(0, split);
  const prefix = title.slice(split + SEPARATOR.length);
  return PREFIX.test(prefix) ? { label, prefix } : null;
}

export function unnamedCodexTitle(title: string | undefined): string | null {
  const parsed = codexTitle(title);
  return parsed &&
    CONVERSATION_ID_PATTERN.test(parsed.label) &&
    parsed.prefix === `${parsed.label.slice(0, 29)}...`
    ? parsed.label
    : null;
}

/** For an already registered ID, an exact matching title suffix corroborates its current pane. */
export function codexTitleMatches(title: string | undefined, id: string): boolean {
  const parsed = codexTitle(title);
  return (
    parsed !== null &&
    CONVERSATION_ID_PATTERN.test(id) &&
    parsed.prefix === `${id.slice(0, 29)}...` &&
    (!CONVERSATION_ID_PATTERN.test(parsed.label) || parsed.label === id)
  );
}
