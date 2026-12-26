// Help synopses generated from parser options, so a flag a command accepts always appears in its
// help. Binary-neutral: each CLI names itself and supplies its own command table.
import type { ParseArgsConfig } from "node:util";

export type Options = NonNullable<ParseArgsConfig["options"]>;

export interface CommandSpec {
  readonly summary: string;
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
    return token;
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

/** The usage text a command prints with a usage error: one `BINARY ...` line per form. */
export function usageText(binary: string, lines: readonly string[]): string {
  return lines
    .map((line, index) => `${index === 0 ? "usage:" : "      "} ${binary} ${line}`)
    .join("\n");
}
