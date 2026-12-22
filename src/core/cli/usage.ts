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
   * as optional, `NAME=VALUE` takes one fixed value, and an upper-case token such as `ID`,
   * `ADDRESS...`, `[ID]` or `[ADDRESS...]` is a positional argument. Every option appears in at
   * least one form.
   */
  readonly forms: readonly (readonly string[])[];
  /** The command has a text form, printed with `--format text` or, for `default`, without it. */
  readonly text?: true | "default";
}

function flag(placeholders: Readonly<Record<string, string>>, spec: CommandSpec, token: string) {
  // An upper-case token such as `ID`, `APP/OLD`, `ADDRESS...` or `[ADDRESS...]` names a positional
  // argument and prints as written.
  if (/^(?:[A-Z][A-Z_/]*(?:\.\.\.)?|\[[A-Z][A-Z_/]*(?:\.\.\.)?\])$/.test(token)) {
    return token;
  }
  const optional = token.endsWith("?");
  const [name = "", fixed] = (optional ? token.slice(0, -1) : token).split("=");
  const option = spec.options[name];
  if (option === undefined) {
    throw new Error(`help names an unknown option --${name}`);
  }
  const value =
    option.type === "string"
      ? ` ${fixed ?? spec.values?.[name] ?? placeholders[name] ?? "VALUE"}`
      : "";
  const text = `--${name}${value}${option.multiple === true ? " ..." : ""}`;
  return optional ? `[${text}]` : text;
}

/** The option names the forms of `spec` take, without positional arguments. */
export function formOptions(spec: CommandSpec): Set<string> {
  return new Set(
    spec.forms
      .flat()
      .filter((token) => !/^\[?[A-Z]/.test(token))
      .map((token) => token.replace(/\?$/, "").split("=")[0]!),
  );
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
