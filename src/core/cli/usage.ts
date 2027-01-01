// Help synopses generated from parser options, so a flag a command accepts always appears in its
// help. Binary-neutral: each CLI names itself and supplies its own command table.
import type { ParseArgsConfig } from "node:util";

export type Options = NonNullable<ParseArgsConfig["options"]>;

export interface CommandSpec {
  /** One short sentence. */
  readonly summary: string;
  /** The rest, which only the help of the command prints. */
  readonly notes?: readonly string[];
  readonly values?: Readonly<Record<string, string>>;
  readonly options: Options;
  /**
   * The accepted forms. Each lists the options it takes in help order; a trailing `?` marks one
   * as optional, `A|B` takes one of the two, `NAME=VALUE` takes one fixed value, and an upper-case
   * token such as `ID`, `ADDRESS...`, `[ID]` or `[ADDRESS...]` is a positional argument. Every
   * option appears in at least one form.
   */
  readonly forms: readonly (readonly string[])[];
}

function flag(
  placeholders: Readonly<Record<string, string>>,
  spec: CommandSpec,
  token: string,
): string {
  // An upper-case token such as `ID`, `PROJECT/OLD`, `ADDRESS...` or `[ADDRESS...]` names a
  // positional argument and prints as written.
  if (/^(?:[A-Z][A-Z_/]*(?:\.\.\.)?|\[[A-Z][A-Z_/]*(?:\.\.\.)?\])$/.test(token)) {
    return spec.values?.[token] ?? token;
  }
  const optional = token.endsWith("?");
  const names = optional ? token.slice(0, -1) : token;
  if (names.includes("|")) {
    const choices = names.split("|").map((name) => flag(placeholders, spec, name));
    return optional ? `[${choices.join(" | ")}]` : `(${choices.join(" | ")})`;
  }
  const [name = "", fixed] = names.split("=");
  const option = spec.options[name];
  if (option === undefined) {
    throw new Error(`help names an unknown option --${name}`);
  }
  const value =
    option.type === "string"
      ? ` ${fixed ?? spec.values?.[name] ?? placeholders[name] ?? "VALUE"}`
      : "";
  const text = `--${name}${value}`;
  // A repeatable option: `[--flag VALUE]...`, after one required use when it is required.
  const more = option.multiple === true ? "..." : "";
  return optional ? `[${text}]${more}` : more === "" ? text : `${text} [${text}]${more}`;
}

/** One `COMMAND ...` line per accepted form; `placeholders` names each string option's value. */
export function formSynopsis(
  placeholders: Readonly<Record<string, string>>,
  command: string,
  spec: CommandSpec,
): string[] {
  return spec.forms.map((form) =>
    [command, ...form.map((token) => flag(placeholders, spec, token))].join(" "),
  );
}

/** The widest line of help. */
const WIDTH = 100;

/** The lines of `text`, broken at the spaces that `at` matches; each after the first starts with `hang`. */
export function folded(text: string, hang: string, at = /(?<=\S) /u): string[] {
  const lines: string[] = [];
  let line: string | undefined;
  for (const part of text.split(at)) {
    if (line === undefined) {
      line = part;
    } else if (`${line} ${part}`.length > WIDTH) {
      lines.push(line);
      line = `${hang}${part}`;
    } else {
      line += ` ${part}`;
    }
  }
  return [...lines, line!];
}

/** As `folded`, for a usage line, which breaks only before an option or an optional argument. */
export const foldedUsage = (line: string, hang: string): string[] =>
  folded(line, hang, /(?<!\|) (?=\[|\(|--)/u);
