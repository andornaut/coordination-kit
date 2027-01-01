# Wake service

One service per user delivers notices to Claude, Grok, Pi, Pi Roam and Vibe sessions across all workspaces.
If it stops, commands still work and messages stay in the store. Pending wakes resume when the service
returns. Codex uses its own app server.

See [installation](../guides/getting-started.md#run-the-wake-service) for how to run the service.
[`service unit`](commands.md#service-unit) prints a systemd unit or launchd agent,
[`service run`](commands.md#service-run) starts the service and
[`service show`](commands.md#service-show) reports its status.

## Division of work

The service knows no workspace, session or message. A client connects, names a command and stays connected; the service
runs the command when there may be something to announce and passes on what it prints. The command is
[`wake next`](commands.md#wake-next) of [the kit that the session's workspace runs](configuration.md#the-kit-that-runs), so:

- a new release in a workspace, or of the user's command, applies at the next run, without a restart of the service or a session;
- one service serves workspaces with different releases of the kit;
- a change to messages, sessions or stores does not touch the service.

| Client                                                                               | Connections                                    |
| ------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `dist/connect.js`, the [connector](messages.md#claude-connector) of a Claude session | One                                            |
| The [Pi extension](messages.md#pi-and-pi-roam), in the Pi process                    | One for the current session                    |
| The [Pi Roam plugin](messages.md#pi-and-pi-roam), in the Pi Roam server              | One for each session                           |
| `dist/vibe.js`, the [relay](messages.md#vibe-relay) of a Vibe session                | One while its conversation is open             |
| `dist/grok.js`, the [companion](messages.md#grok-companion) of a Grok session        | One while its window has one conversation open |

## Compatibility

The protocol version covers every socket line and the command's input and output. Changing any of
these requires a new protocol number. A kit release can support several versions. The client and
service use the highest version they share.

If there's no common version, the client sends nothing. Each wake is `refused` with
`wake-service-incompatible`. `status` and [`service show`](commands.md#service-show) list the versions
each side supports. Install the newer release for the service and restart it.

`service show` compares the service with the kit that runs the command. Run it with each workspace's own copy to compare
that one. It reports `unreachable` if the service fails to answer or sends an invalid greeting or status. A valid
greeting identifies `coordination-kit` and gives a version string and an array of integer protocol numbers. The status
must include a positive integer PID, a parseable start time and a nonnegative integer subscription count.

| Protocol | Spoken since |
| -------- | ------------ |
| 1        | 0.43.0       |

## Socket

The service listens at `$XDG_RUNTIME_DIR/coordination-kit/service.sock`, or below `/run/user/UID` without that variable,
and on macOS by default at `~/.local/state/coordination-kit/service.sock`, with mode `0600`.
Set `COORDINATION_KIT_SERVICE_SOCKET` to override the path. The service appends `.lock` to the socket path and holds
that lock while it runs. A busy lock or a successful connection to the existing socket gives `service-running`.

On startup the service replaces a stale socket only if the connection fails with `ECONNREFUSED` or `ENOENT`.
Other errors, including permission failures, stop startup and leave the path intact. The service refuses to replace
anything other than a socket.

A client that cannot connect or loses its connection tries again after 1 second, doubling to 30 seconds.

## Protocol 1

Each side sends one JSON object per line. The limit is 1 MiB of UTF-8 per line, excluding the newline.
Exceeding the limit closes the connection even before the newline arrives. Invalid JSON, a value other than
an object or an unrecognized request also closes the connection.

The service sends the greeting first, on every connection. Its three fields are the same in every protocol:

```json
{ "protocols": [1], "service": "coordination-kit", "version": "0.43.0" }
```

A client then sends one request.

| Request                                                   | Answer                                                         |
| --------------------------------------------------------- | -------------------------------------------------------------- |
| `{"protocol": 1, "status": true}`                         | `{"pid": N, "startedAt": "ISO", "subscriptions": N}`           |
| `{"protocol": 1, "subscribe": {"command", "cwd", "env"}}` | A line `{"seq": N, "text": TEXT}` for each notice, as it comes |

`command` is the program and its arguments, `cwd` an absolute path and `env` the whole environment of the command. The
clients of the kit pass only folders, the search path and the language.

### Runs

The service runs the command of a subscription, one run at a time, with one JSON object on its standard input:

```json
{ "event": "open", "id": "UUID", "state": null }
```

`event` is `open` for the first run, `change` for later ones and `close` for the last, after the client has left. A
service that is stopped gives no last run, because its clients live on and connect to the next one. `id` names the
subscription. `state` is what the last run returned, `null` at first; the service does not read it. The command prints
one object and exits 0:

```json
{ "state": {}, "notices": [], "watch": ["/absolute/path"], "after": 300000 }
```

| Field     | Meaning                                                        |
| --------- | -------------------------------------------------------------- |
| `state`   | For the next run.                                              |
| `notices` | Sent to the client in order.                                   |
| `watch`   | The files whose next change starts a run. They need not exist. |
| `after`   | Optional: milliseconds after which a run starts in any case.   |

A run has 60 seconds, and at most 4 run at once. One that fails is logged and tried again after 5 seconds, doubling to
10 minutes. The service compares every watched file each 30 seconds, on macOS each 2 seconds, which finds a change that
the kernel did not report.

## Log

`journalctl --user -u coordination-kit` shows the log of the systemd unit. On macOS launchd writes it to
`~/Library/Logs/coordination-kit.log`. Delivery Kit's runner logs by the same convention:

- **Line:** `SUBJECT: MESSAGE (CODE)`. The subject is the folder of a session; a line about the service itself has none.
  The code appears only where a refusal has one.
- **Message:** one entry for each thing that happened, in words for a person. It starts in lower case and has no full
  stop, JSON, time, program name or internal name. `\n` replaces a newline.
- **Levels:**
  - `error`: it will not mend itself, or a person has to act.
  - `warning`: it failed and is tried again, or the service works with less.
  - `info`: a start, a stop, a change or a result.
  - `debug`: routine without a change, such as a session that connected or a notice that was sent.
- **Lifecycle:** `started VERSION: FACTS`, `stopping: SIGNAL`, `stopped`.
- **Repeats:** a failure that is tried again ends with `; next try in 5 s`. The first of a run is a warning and repeats
  are `debug` until the cause changes. The end of a run is `works again after 12 failures`, at `info`.
- **Files:** without the journal, the same line follows an ISO time with its offset and the level:
  `2026-12-28T02:00:00-05:00 warning /srv/demo: ...`.

In the journal, output without a level, such as a crash, is a `warning`. `-p warning` shows only what is wrong, and
`-p info` leaves out the routine.
