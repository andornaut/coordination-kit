# CLI principles

Coordination Kit's commands share one command-line grammar, the same global options, the same
output and error format, and one vocabulary. The [command reference](commands.md) describes the
commands; this page states the rules they follow.

## Principles

1. **Grammar.** `KIT [GLOBAL] NOUN VERB [SUBJECT...] [--options]`. Bare top-level verbs are only
   `init`, `check`, `status` and `help`, plus bare verbs for the kit's primary noun.
2. **Global options**, accepted anywhere before `--`: `--root DIR` (else `COORDINATION_KIT_ROOT`,
   else the working directory), `--format json|text`, `-h`/`--help` and `--version [--json]`.
   Every kit has a `help [WORDS...]` verb.
3. **Selectors.** A command that filters by app or crew takes variadic `ADDRESS...`. A record
   reference is `KIND:ID`, or a bare ID when the flag names the kind.
4. **Output.** Stdout is short plain text, for the people and agents that read it. `--format json`
   prints one compact camelCase JSON object that starts with `schema`. A command whose output only a
   program reads has one format. A validation result is
   `{schema, ok, problems: [{code, message, path?, line?, subject?}], warnings: [...]}`.
5. **Exit codes.** 0 success, 1 problems or a transient error, 2 usage, 3 refusal. `status` exits
   0 whenever it prints a report, with `complete: false` for partial data.
6. **Errors.** Stderr is `KIT: MESSAGE` and one `Hint: run KIT COMMAND --help` line, never the full
   usage. A refusal is one JSON line `{"error": CODE, "reason"?, ...subject}`, the last line on
   stderr. Codes are `noun-problem`, such as `address-unknown`, `app-unknown` and `config-missing`.
7. **Check and status.** `check` is static validation of configuration and files, with no network,
   and exits 1 on problems. `status` is a read-only runtime report.
8. **Explicit scope.** A destructive bulk action needs `ADDRESS...` or `--all`. Nothing is
   interactive, and commands that rewrite or delete state act directly.
9. **Shared flags.** `--reason TEXT`, `--key KEY`, `--evidence REF...`, `--state` and `--since` for
   lists, `--harness`, and durations with units (`--timeout 15m`, `--poll 5s`).

No kit has a `migrate` command. A migration is a one-off script run in a planned offline window.

## Vocabulary

| Concept                                         | Term               | Replaces                                     |
| ----------------------------------------------- | ------------------ | -------------------------------------------- |
| Directory holding `coordination-kit.json`       | root               | Coordination Kit root, workspace root        |
| Registered unit of code and crews               | app                | project, delivery app                        |
| `APP` or `APP/CREW`                             | address            | ADDR, crew key                               |
| A position agents fill within an app            | crew               | role                                         |
| One harness conversation                        | conversation       | session ID, thread, native ID                |
| A named member of a crew                        | session            | pane, frontend, live session, binding        |
| A stored message                                | message            | original                                     |
| Recording a message's delivery                  | take (`taken`)     | collect, deliver                             |
| A wake a guard withholds                        | refused            | guarded                                      |
| The MCP server that announces Claude wakes      | wake server        | channel server                               |
| `claude`, `codex`, `mistral`, `pi` or `pi-roam` | harness            | positional harness name                      |
| The root's delivery process                     | runner             | root, delivery or managed runner             |
| One authorized delivery                         | delivery (`--key`) | departure, one-off delivery, request receipt |
| Recorded withholding of wakes or work           | hold               | `--held`                                     |
| Tracked unit of work                            | work item          | task, proposed item, work-file item          |
| Failing validation result                       | problems           | findings, problem                            |
| Non-failing note                                | warnings           | notes                                        |
| Evidence pointer                                | `--evidence REF`   | `--evidence TEXT`                            |
| Record reference                                | `KIND:ID`          | `KIND=REF`                                   |
