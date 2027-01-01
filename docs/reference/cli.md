# CLI principles

See the [command reference](commands.md) for individual commands and their results.

## Principles

1. **Grammar.** `coordination-kit NOUN VERB [SUBJECT...] [--options]`. The only commands without a noun
   are `init`, `check`, `status` and `help`.
2. **Global options:** `--workspace DIR`, `--format text|json` (text by
   default), `-h`/`--help` and `--version`, which prints JSON only with `--format json`.
3. **[Root](commands.md#root).** `--workspace`, then `COORDINATION_KIT_WORKSPACE`, then the nearest workspace
   at or above the working directory. When none was named, a command about a project, message, question or calling session of
   another workspace can use that one. A directory in a linked worktree means
   that repository's primary checkout. `init` alone refuses in a linked worktree, with `checkout-not-primary`. The copy
   that the root pins in `node_modules`, or the user's command with [`"kit": "path"`](configuration.md#the-kit-that-runs), runs the command, also when another copy was called. The exceptions are the
   `service` and `completion` commands and `instructions show setup`, which belong to no root, and the `init` of a newer copy, which upgrades the root.
4. **Selectors** are positional and take several: `status [ADDRESS...]`, `work list [PROJECT...]`. Without one, a
   list covers the whole workspace. `PROJECT`
   alone means the project's default role where one role is needed and all its roles elsewhere. A
   record reference is `KIND:ID`, or a bare ID when the flag names the kind.
5. **Refusals.** Text is `coordination-kit: WORKSPACE: REASON (CODE)`, or `coordination-kit: WORKSPACE: CODE` for a code without a
   reason, by the [rules of all text](commands.md#output-and-exit-status). With
   `--format json` it is one JSON line `{"error": CODE, "reason"?, ...}`, the last on stderr, where
   `reason` is the text's message without the workspace. Refusals from setup and configuration loading use fixed labels or
   JSON pointers for location, and do not repeat supplied values in their causes or actions. Usage errors and exit 1
   failures are text in both formats.
6. **Codes** are `noun-problem` and the same for the same condition: `project-unknown`,
   `address-unknown`, `session-missing`, `config-missing`, `config-invalid`,
   `checkout-not-primary`, `kit-missing` and `kit-unsupported`.
7. **Exit codes.** 0 success; 1 problems or a failure; 2 bad arguments, malformed values included;
   3 a refusal, missing setup included.
8. **Usage errors** are `unknown command "X"`, `unknown option --x` or
   `PROJECT is required`, then one `Hint: run coordination-kit COMMAND --help` line. They never print an
   option's value or the full usage. Usage names a value with one placeholder, such as `WORK`, `HARNESS` or `DATE`, and
   the help of the command says once what it takes.
9. **Problems.** Stdout carries the answer to what was asked and stderr says why a command did not
   do it; nothing prints on both. `check` and `status` print the problems they find on stdout, and
   `check` exits 1 when there are any. A command that acts and fails prints its causes on stderr.
   A problem line is `error: SUBJECT: MESSAGE (CODE)` or `warning: SUBJECT: MESSAGE (CODE)`, where
   `SUBJECT` is the most specific thing to fix: a file as `PATH` or `PATH:LINE`, with `PROJECT:` before
   a path relative to a project, a JSON pointer after a configuration file, else the session, address or
   project. [Output](commands.md#output-and-exit-status) gives the JSON fields.
10. **Status** is a read-only report in plain text lines. What it finds does not change the exit code; a
    source that it could not read does, with exit 1 after the report. A store not created yet is no failure.
11. **JSON output** is one compact line, camelCase, with `schema` first. A command whose output
    only a program reads has one format.
12. **Shared flags.** `--reason TEXT`, `--key KEY`, `--harness HARNESS`. Usage shows a repeatable flag as
    `[--flag VALUE]...`, and help starts with lowercase `usage:`. An option for a long text has a form that reads
    [a file](commands.md#text-from-a-file), such as `--text-file FILE` for `--text TEXT`.

`check` validates configuration and files offline. Destructive bulk actions require explicit
`ADDRESS...` arguments or `--all`. Commands that rewrite or delete state act without confirmation.
The only interactive question concerns directory trust at session startup.

Migrations use one-off scripts during planned downtime. There is no `migrate` command.

## Vocabulary

| Concept                                              | Term               |
| ---------------------------------------------------- | ------------------ |
| Directory holding `coordination-kit.json`            | root               |
| A repository, or a part of one, in the workspace     | project            |
| `PROJECT` or `PROJECT/ROLE`                          | address            |
| What sessions of a project are responsible for       | role               |
| One harness conversation                             | conversation       |
| A registered conversation, at one address            | session            |
| A stored message                                     | message            |
| Recording a message's delivery                       | take (`taken`)     |
| A wake a guard withholds                             | refused            |
| The user's process that announces wakes              | wake service       |
| What Claude Code starts to reach it                  | connector          |
| `claude`, `codex`, `grok`, `pi`, `pi-roam` or `vibe` | harness            |
| The root's delivery process                          | runner             |
| One authorized delivery                              | delivery (`--key`) |
| Tracked unit of work                                 | work item          |
| What replaces old closed work files, by topic        | summary            |
| Failing validation result                            | problems           |
| Non-failing note                                     | warnings           |
| Record reference                                     | `KIND:ID`          |
