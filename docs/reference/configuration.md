# Configuration

`workspace-kit.json` at the workspace root holds all Workspace Kit
configuration. Every command reads it, and a missing file exits 3; see
[exit status](commands.md#output-and-exit-status). Apps, roles, short names
and brief roots are set in `coordination-kit.json`; see Coordination Kit's
[configuration](https://github.com/andornaut/coordination-kit/blob/v20.4.0/docs/reference/configuration.md).

## Example

This example names the tmux sessions `claude-games` and `codex-games`,
launches Claude with Remote Control titles such as `games: ada-tech`, and lets
Workspace Kit start and stop the workspace's Delivery Kit runner.

```json
{
  "schema": 3,
  "tmux": { "namespace": "games" },
  "claude": {
    "remoteControl": true,
    "remoteControlTitlePrefix": "games"
  },
  "delivery": {
    "managed": true,
    "notify": ["games-workspace"]
  }
}
```

## Keys

`schema` must be 3. Every other key is optional. An unknown key at the top
level, in `tmux`, in `claude` or in `delivery` is refused.

| Key                               | Default                   | Meaning                                                                         |
| --------------------------------- | ------------------------- | ------------------------------------------------------------------------------- |
| `schema`                          | None, required            | `3`.                                                                            |
| `tmux.namespace`                  | The root's directory name | The tmux session suffix: `claude-NAMESPACE` and `codex-NAMESPACE`.              |
| `claude.remoteControl`            | `true`                    | Launch Claude with `--remote-control`. Codex is unaffected.                     |
| `claude.remoteControlTitlePrefix` | None                      | Prefix of the Remote Control title on the next launch.                          |
| `delivery.managed`                | `false`                   | `true` when Workspace Kit starts and stops the workspace's Delivery Kit runner. |
| `delivery.notify`                 | `[]`                      | Distinct extra app or role addresses for runner reports, one `--notify` each.   |

### tmux

`tmux.namespace` must be a valid tmux name: a letter or digit followed by
letters, digits, hyphens or underscores. Any other character, including `.`,
is a settings error, which `check` reports. Without `tmux.namespace`,
Workspace Kit takes the root's directory name and replaces every other
character with a hyphen, so `my.app` becomes `my-app`. It uses `workspace`
when the result does not start with a letter or digit. Window names come from
`coordination-kit.json`; see
[Session names](../design/architecture.md#session-names).

### claude

`claude.remoteControl` adds `--remote-control NAME` to each Claude launch,
with the title described under
[Session names](../design/architecture.md#session-names). A live Claude
frontend must match it; see [Remote configuration](#remote-configuration).
`claude.remoteControlTitlePrefix` starts with a letter or digit and contains
only letters, digits, dots, hyphens and underscores.

Workspace Kit does not configure:

- Codex Remote Control, a property of the Codex app-server daemon that serves
  every Codex role. Manage it on the daemon, for example with
  `codex app-server daemon enable-remote-control`.
- The Claude model. Set it in Claude's own settings or with `/model`.

### delivery

Set `delivery.managed` to `true` for a runner that Workspace Kit starts and
stops, or leave it `false` for a runner managed elsewhere or no runner; see
[Runner lifecycle](../design/architecture.md#runner-lifecycle). Each
`delivery.notify` entry must be an app or role address in `role list`, and
`check` reports any other. `start` passes one `--notify ADDRESS` for each
entry.

## Remote configuration

A live frontend matches its remote configuration when its command line has the
remote option its launch would give it:

| Harness | Matches when                                                                                                          |
| ------- | --------------------------------------------------------------------------------------------------------------------- |
| Claude  | `claude.remoteControl` is `false`, or it is `true` and the frontend runs with `--remote-control`.                     |
| Codex   | The frontend runs with `--remote unix://SOCKET`, where `SOCKET` is the Codex control socket that `role list` reports. |

Workspace Kit keeps a live frontend that does not match and never restarts it:

- `status` and `brief` add the problem
  `ROLE: live frontend lacks matching remote configuration; preserved`.
- `start` reports the role as blocked with that reason, and a full `start`
  keeps the wake pause.
- `brief --send` reports the brief as `not-sent`.

To apply the setting, exit the session with `workspace-kit stop ADDRESS`, then
run `workspace-kit start ADDRESS`. The match covers the command line only; the
Remote Control connection itself needs the caller's own verification. A Claude
session launched while `claude.remoteControl` is `false` receives its brief
without Remote Control.
