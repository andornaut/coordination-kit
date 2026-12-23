# Configuration

`workspace-kit.json` at the workspace root holds all Workspace Kit
configuration. Every command except [`init`](commands.md#init) reads it, and a
missing file exits 3; see [exit status](commands.md#output-and-exit-status). Apps, crews, short names
and the instructions directory, `instructionsRoot`, are set in
`coordination-kit.json`; see Coordination Kit's
[configuration](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/configuration.md).

## Example

This example names the tmux sessions `claude-games`, `codex-games` and
`mistral-games`, launches Claude, Codex and Vibe in `auto` mode
and Claude with Remote Control, and lets Workspace Kit start and stop the
workspace's Delivery Kit runner.

```json
{
  "schema": 6,
  "tmuxSessionSuffix": "games",
  "stopTimeoutSeconds": 60,
  "harnesses": {
    "claude": { "mode": "auto", "remoteControl": true },
    "codex": { "mode": "auto" },
    "mistral": { "mode": "auto" }
  },
  "delivery": {
    "managed": true,
    "notify": ["games-workspace"]
  }
}
```

## Keys

`schema` must be 6. Every other key is optional. An unknown key at the top
level, in `harnesses`, in any harness or in `delivery` is refused.

| Key                              | Default                   | Meaning                                                                              |
| -------------------------------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `schema`                         | None, required            | `6`.                                                                                 |
| `tmuxSessionSuffix`              | The root's directory name | The tmux sessions `claude-SUFFIX`, `codex-SUFFIX`, `mistral-SUFFIX` and `pi-SUFFIX`. |
| `stopTimeoutSeconds`             | `60`                      | How long [`stop`](#stoptimeoutseconds) waits for a running turn.                     |
| `harnesses.claude.mode`          | `auto`                    | The Claude [launch mode](#launch-modes): `bypass` or `auto`.                         |
| `harnesses.claude.remoteControl` | `false`                   | `true` launches Claude with `--remote-control`. Other harnesses are unaffected.      |
| `harnesses.codex.mode`           | `auto`                    | The Codex [launch mode](#launch-modes): `bypass` or `auto`.                          |
| `harnesses.mistral.mode`         | `auto`                    | The Vibe [launch mode](#launch-modes): `bypass` or `auto`.                           |
| `harnesses.pi-roam.server`       | `default`                 | The [Pi Roam server](#pi-roam-server) that runs the sessions.                        |
| `delivery.managed`               | `false`                   | `true` when Workspace Kit starts and stops the workspace's Delivery Kit runner.      |
| `delivery.notify`                | `[]`                      | Distinct extra app or crew addresses for runner reports, one `--notify` each.        |

### tmuxSessionSuffix

`tmuxSessionSuffix` must be a valid tmux name: a letter or digit followed by letters,
digits, hyphens or underscores. Any other character, including `.`, is a
settings error, which `check` reports. Without `tmuxSessionSuffix`, Workspace Kit
takes the root's directory name and replaces every other character with a
hyphen, so `my.app` becomes `my-app`. It uses `workspace` when the result does
not start with a letter or digit. The windows are named after the
[sessions](../design/architecture.md#session-names).

### stopTimeoutSeconds

A whole number from 0 to 3600: how long [`stop`](commands.md#stop) waits for a
running turn to end before it interrupts the turn. The steps after it take up to
25 seconds more, and for Codex another 10. `stop --now` does not wait.

### harnesses

`harnesses` holds one object per harness, `claude`, `codex`, `mistral` (Vibe) and
`pi-roam`. Pi has no setting here. Pi and Pi Roam have no permission prompts, so
their sessions run every command without confirmation.
`harnesses.claude.remoteControl: true` adds `--remote-control NAME` to each
Claude launch, with the name described under
[Session names](../design/architecture.md#session-names). A live Claude
frontend must match it; see [Remote configuration](#remote-configuration).
When a session's
[launch directory](../design/architecture.md#claude-launch-directory) is the
workspace root, the root's `origin` URL must not have a path segment
named `.git`.

Workspace Kit does not configure:

- Codex Remote Control, a property of the Codex app-server daemon that serves
  every Codex session. Manage it on the daemon, for example with
  `codex app-server daemon enable-remote-control`.
- The Claude model. Set it in Claude's own settings or with `/model`.

### Pi Roam server

`harnesses.pi-roam.server` is the name of a Pi Roam server, as `pi-roam --pi NAME`
takes it: lower-case letters, digits, `-` and `_`. A server serves one workspace,
because Coordination Kit's plugin in it belongs to one root. Give each further
workspace its own server. Each server has its own data, plugins, sign-ins and
page. See [Set up Pi Roam](../guides/operations.md#set-up-pi-roam).

### Launch modes

Each `harnesses.*.mode` sets the option its launch adds. Any other
value is a settings error.

| Mode     | Claude                           | Codex                                        | Vibe (`mistral`)                  |
| -------- | -------------------------------- | -------------------------------------------- | --------------------------------- |
| `bypass` | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--approval-policy auto-approve`  |
| `auto`   | `--permission-mode auto`         | `--approve-for-me`                           | `--approval-policy smart-approve` |

`bypass` disables the harness's permission prompts, and for Codex also its
sandbox, so the session runs every command without confirmation. `auto`
routes permission requests through the harness's automatic review, and Codex
keeps its workspace-write sandbox. Vibe uses its native approval policy;
Workspace Kit never adds `--trust`. A live frontend must match its mode; see
[Launch mode match](#launch-mode-match).

### delivery

Delivery is configured when an app's checkout has a `delivery-kit.json`, or when `delivery.managed` is
`true` or `delivery.notify` has an entry. The workspace then needs
[Delivery Kit](../guides/getting-started.md#add-delivery), and `check` reports a missing one with the
files that configure delivery. Without configured delivery, every command and the startup instructions
leave Delivery Kit out.

Set `delivery.managed` to `true` for a runner that Workspace Kit starts and
stops, or leave it `false` for a runner managed elsewhere or no runner; see
[Runner lifecycle](../design/architecture.md#runner-lifecycle). Each
`delivery.notify` entry must be an app or crew address in `crew list`, and
`check` reports any other.

## Remote configuration

A live frontend matches its remote configuration when its command line has the
remote option its launch would give it:

| Harness          | Matches when                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Claude           | `harnesses.claude.remoteControl` is `false` or omitted, or it is `true` and the frontend runs with `--remote-control`. |
| Codex            | The frontend runs with `--remote unix://SOCKET`, where `SOCKET` is the Codex control socket that `crew list` reports.  |
| Pi, Pi Roam      | Always. Wakes arrive through Coordination Kit's extension or plugin.                                                   |
| Vibe (`mistral`) | Local frontend only. Remote Control and automatic native inbox wakes are unavailable.                                  |

Workspace Kit keeps a live frontend that does not match and never restarts it:

- `status` and `instructions` add the problem `remote-configuration-mismatch`,
  whose message names the command that applies the setting, `workspace-kit restart --session NAME`.
- `start` reports the session as blocked with that reason and keeps the wake pause.
- `instructions send` reports the orientation as `not-sent`.

The match covers the command line only; the
Remote Control connection itself needs the caller's own verification. A Claude
session launched while `harnesses.claude.remoteControl` is `false` or omitted
receives its startup instructions without Remote Control.

## Launch mode match

Workspace Kit reads a live frontend's mode from its command line:

| Harness          | `bypass`                                                                  | `auto`                            |
| ---------------- | ------------------------------------------------------------------------- | --------------------------------- |
| Claude           | `--dangerously-skip-permissions` or `--permission-mode bypassPermissions` | `--permission-mode auto`          |
| Codex            | `--dangerously-bypass-approvals-and-sandbox`                              | `--approve-for-me`                |
| Pi, Pi Roam      | Always                                                                    | Not available                     |
| Vibe (`mistral`) | `--approval-policy auto-approve`                                          | `--approval-policy smart-approve` |

A frontend matches when it runs in the configured mode of its harness. One
with options for neither mode, or for both, has no known mode and matches
neither. Workspace Kit handles a live frontend that does not match as under
[Remote configuration](#remote-configuration), with the problem `mode-mismatch`.
