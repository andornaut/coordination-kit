# CLI principles

Coordination Kit's commands share one command-line grammar, the same global options, the same
output and error format, and one vocabulary. The [command reference](commands.md) describes the
commands; this page states the rules they follow.

## Principles

1. **Grammar.** `KIT NOUN VERB [SUBJECT...] [--options]`. Bare top-level verbs are only `init`,
   `check`, `status` and `help`, plus bare verbs for the kit's primary noun.
2. **Global options**, the same in every kit: `--root DIR`, `--format text|json` (text by
   default), `-h`/`--help` and `--version`, which prints JSON only with `--format json`. Every kit
   has a `help [WORDS...]` verb.
3. **Root.** `--root`, then `COORDINATION_KIT_ROOT`, then the working directory. Whichever results,
   a directory in a linked worktree means that repository's primary checkout. `init` alone refuses
   in a linked worktree, with `checkout-not-primary`. The copy that the root pins in `node_modules`
   runs the command, also when another copy was called.
4. **Selectors** are positional and take several: `status [ADDRESS...]`, `check [APP...]`. `APP`
   alone means the app's default crew where one crew is needed and all its crews elsewhere. A
   record reference is `KIND:ID`, or a bare ID when the flag names the kind.
5. **Refusals.** Text is `KIT: REASON (CODE)`, or `KIT: CODE` for a code without a reason. With
   `--format json` it is one JSON line `{"error": CODE, "reason"?, ...}`, the last on stderr, where
   `reason` is the text's message. Usage errors and exit 1 failures are text in both formats.
6. **Codes** are `noun-problem` and the same for the same condition in every kit: `app-unknown`,
   `crew-unknown`, `session-unknown`, `address-unknown`, `config-missing`, `config-invalid`,
   `checkout-not-primary`, `kit-missing` and `kit-unsupported`.
7. **Exit codes.** 0 success; 1 problems or a failure; 2 bad arguments, malformed values included;
   3 a refusal, missing setup included.
8. **Usage errors** are `KIT: unknown command "X"`, `KIT: unknown option --x` or
   `KIT: APP is required`, then one `Hint: run KIT COMMAND --help` line. They never print an
   option's value or the full usage.
9. **Problems.** Stdout carries the answer to what was asked and stderr says why a command did not
   do it; nothing prints on both. `check` and `status` print the problems they find on stdout, and
   `check` exits 1 when there are any. A command that acts and fails prints its causes on stderr.
   A problem line is `error: SUBJECT: MESSAGE (CODE)` or `warning: SUBJECT: MESSAGE (CODE)`, where
   `SUBJECT` is the most specific thing to fix: a file as `PATH` or `PATH:LINE`, with `APP:` before
   a path relative to an app, a JSON pointer after a configuration file, else the session, crew or
   app. `check` ends with one count line, such as `2 problems, 1 warning` or `No problems`. In
   JSON the result is `{schema, ok, problems: [{code, message, path?, line?, subject?}], warnings}`.
10. **Status** is a read-only runtime report in plain text lines. Problems it lists do not change
    the exit code. When a source it reports on could not be read, it prints the report, then exits
    1, or 3 with the source's own refusal. A store not created yet is not a failure.
11. **JSON output** is one compact line, camelCase, with `schema` first. A command whose output
    only a program reads has one format.
12. **Shared flags.** `--reason TEXT`, `--key KEY`, `--evidence REF`, `--harness HARNESS`,
    `--session NAME`, `--timeout DURATION` with a unit and `--instructions`, which prints only a
    command's [instructions for agents](../design/coordination.md#output-for-agents). Usage shows a repeatable flag as
    `[--flag VALUE]...`, and help starts with lowercase `usage:`.

`check` is static validation of configuration and files, with no network. A destructive bulk
action needs an explicit `ADDRESS...` or `--all`. Nothing is interactive, and commands that
rewrite or delete state act directly.

No kit has a `migrate` command. A migration is a one-off script run in a planned offline window.

## Vocabulary

| Concept                                       | Term               |
| --------------------------------------------- | ------------------ |
| Directory holding `coordination-kit.json`     | root               |
| Registered unit of code and crews             | app                |
| `APP` or `APP/CREW`                           | address            |
| A position agents fill within an app          | crew               |
| One harness conversation                      | conversation       |
| A named member of a crew                      | session            |
| A stored message                              | message            |
| Recording a message's delivery                | take (`taken`)     |
| A wake a guard withholds                      | refused            |
| The MCP server that announces Claude wakes    | wake server        |
| `claude`, `codex`, `pi`, `pi-roam` or `vibe`  | harness            |
| The root's delivery process                   | runner             |
| One authorized delivery                       | delivery (`--key`) |
| Tracked unit of work                          | work item          |
| What replaces old closed work files, by topic | summary            |
| Failing validation result                     | problems           |
| Non-failing note                              | warnings           |
| Evidence pointer                              | `--evidence REF`   |
| Record reference                              | `KIND:ID`          |
