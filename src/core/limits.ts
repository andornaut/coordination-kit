// How long the texts that a person or an agent gives may be, by the kind of text. They hold for new
// input only: a longer text that the store already has is read as it is.

/** What lists and menus show, one line: a title, an approval, an option of a question, a Git author. */
export const MAX_LABEL = 200;
/** Why something was blocked, cancelled or closed, one line. */
export const MAX_REASON = 1000;
/** A text to read: a scope, a question, its answer, a field of a review finding. */
export const MAX_TEXT = 4000;
/** A project, role, item or question ID. */
export const MAX_ID = 64;
/** The body of a message, and so a one-off task, in bytes of UTF-8. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Whether `value` has at most `max` characters, where an emoji outside the basic plane is one, not two. */
export const isWithin = (value: string, max: number): boolean =>
  value.length <= max || (value.length <= 2 * max && [...value].length <= max);

/** Whether `value` is one nonblank line of at most `max` characters, without NUL. */
export const isLine = (value: string, max: number): boolean =>
  value.trim() !== "" && isWithin(value, max) && !/[\r\n\0]/.test(value);
