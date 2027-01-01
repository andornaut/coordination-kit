// The person behind a work entry, as Git's `user.name` and `user.email` name them.
import { oneLine } from "../../core/cli/text.ts";
import { GitError, type GitRunner } from "../../core/git.ts";
import { isWithin, MAX_LABEL } from "../../core/limits.ts";
import { isRecord } from "../../core/validate.ts";
import { secretShape } from "../secrets.ts";

/** At least one of the two. */
export type Author = { readonly email?: string; readonly name?: string };

const FIELDS = ["email", "name"] as const;

/** Whether `value` is one bounded line, as `gitAuthor` records it. */
function isField(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value !== "" &&
    isWithin(value, MAX_LABEL) &&
    oneLine(value) === value
  );
}

export function isAuthor(value: unknown): value is Author {
  return (
    isRecord(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(
      ([key, field]) => (FIELDS as readonly string[]).includes(key) && isField(field),
    )
  );
}

/** The author that a record holds, without a secret-shaped field; undefined when none is left. */
export function recordedAuthor(value: unknown): Author | undefined {
  if (!isAuthor(value)) {
    return undefined;
  }
  const author = Object.fromEntries(
    Object.entries(value).filter(([, field]) => secretShape(field) === null),
  );
  return isAuthor(author) ? author : undefined;
}

/**
 * The author that Git is configured with in `checkout`, or undefined without a name and an email. A
 * value that is too long or secret-shaped counts as not configured.
 */
export function gitAuthor(git: GitRunner, checkout: string): Author | undefined {
  const author: { email?: string; name?: string } = {};
  for (const field of FIELDS) {
    let value: string;
    try {
      value = oneLine(git(checkout, ["config", "--get", `user.${field}`]));
    } catch (error) {
      if (error instanceof GitError) {
        continue;
      }
      throw error;
    }
    if (isField(value)) {
      author[field] = value;
    }
  }
  return recordedAuthor(author);
}

/**
 * Whether two authors are one person: by email, ignoring case, when both have one, else by name.
 * Undefined when neither can be compared.
 */
export function samePerson(a: Author | undefined, b: Author | undefined): boolean | undefined {
  if (a?.email !== undefined && b?.email !== undefined) {
    return a.email.toLowerCase() === b.email.toLowerCase();
  }
  return a?.name !== undefined && b?.name !== undefined ? a.name === b.name : undefined;
}

/** The name, with the email when one of `others` is another person of that name; else the email. */
export function authorText(author: Author, others: readonly (Author | undefined)[]): string {
  const { email, name } = author;
  if (name === undefined) {
    return email!;
  }
  const shared = others.some(
    (other) => other?.name === name && samePerson(author, other) === false,
  );
  return shared ? `${name} <${email!}>` : name;
}
