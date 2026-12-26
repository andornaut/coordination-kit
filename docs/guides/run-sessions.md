# Running sessions

`coordination-kit` stands for the command [on `PATH`](getting-started.md#install-on-path).
[Commands](../reference/commands.md#run-sessions) has each command's options and report.

| To                                                                     | Run                                                                                    |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| See questions, messages, sessions, work and what to do next            | `coordination-kit status`, or `status PROJECT` for one project                         |
| Resume every session, such as after a reboot or a power loss           | `coordination-kit session start`                                                       |
| Create a session of a harness at each address without one              | `coordination-kit session start --harness H`                                           |
| Start the sessions of one project or role                              | `coordination-kit session start ADDRESS`                                               |
| Make another harness the lead, and start its session                   | `coordination-kit session start ADDRESS --harness H --lead`                            |
| Make another harness the lead whose session exists                     | `coordination-kit session lead ADDRESS --harness H`                                    |
| Stop the former lead, which keeps running                              | `coordination-kit session stop ADDRESS --harness OLD`                                  |
| Move the whole workspace to another harness                            | `coordination-kit session start --harness H --lead`, then `session stop --harness OLD` |
| Stop one harness, such as one whose quota runs out                     | `coordination-kit session stop --harness H`                                            |
| Stop everything before a reboot                                        | `coordination-kit session stop --all`                                                  |
| Remove a stopped session for good                                      | `coordination-kit session remove ADDRESS --harness H`                                  |
| Apply a new release, permission mode or Remote Control setting         | `coordination-kit session restart --all`, or `ADDRESS --harness H`                     |
| Send a session the changes of its instructions                         | `coordination-kit session instruct ADDRESS --harness H`                                |
| Put a session under its group in the Claude or Codex app               | `coordination-kit session regroup ADDRESS --harness H`                                 |
| Finish the start of a session that did not reach its working directory | `coordination-kit session start ADDRESS --harness H`                                   |

`session stop`, `restart` and `regroup` wait up to 10 minutes for each session to be idle, so they interrupt no turn and
lose no question. Answer what a session asks, or add `--now` to `stop` or `restart`.

Each harness except Pi Roam has a tmux session with one window for each of its sessions: `claude` in a workspace of one
project, else `claude-` and the [suffix](../reference/configuration.md#launch) of the workspace. Several workspaces of one
project share it, also with windows of your own, and the kit changes only the windows of its own workspace's sessions.
`session start` prints how to open it. Pi Roam sessions are on the page of its server.

## Steps that need you

The kit does not do these, because each is a decision or happens in a program that has no interface for it:

- **Directory trust.** At a terminal, `session start` asks you once for the directories of the harness. To an agent it
  reports `directory-not-trusted` with the command to run once you agree. To agree in advance to every directory below
  a folder, list it in [`trustedParents`](../reference/configuration.md#user-configuration). Claude's dialog stays for you when it lists
  what the directory's settings run: answer it in the pane and run `session start` again.
- **Sign-in and other first-run prompts.** `session start` and `status` name the prompt that waits in a pane. Answer it
  there and run `session start` again.
- **A blocked session whose pane or process is not verified.** Inspect the pane. The kit never ends a process that it
  cannot identify.
- **A session that worked in the workspace root.** It has loaded the root's instruction files. Only a new
  conversation drops them.
- **An old title in the Claude app.** A session gets its new title when it is launched again. Until then, run
  `/rename NAME` in the session.
- **A root whose `origin` URL has a path segment named `.git`.** Claude Remote Control refuses it. Set another URL.
- **Vibe messages.** Vibe has no transport for wakes, so the session collects its messages with
  `coordination-kit msg list`.

## Codex conversations

Codex resumes an archived conversation only after you unarchive it in the session's window.

Codex can refuse to resume a conversation that its server still has loaded, with
`Cannot apply --approve-for-me to a different workspace`. This happens after the conversation was opened from Codex's
task list, or when its session ended soon after `/new`. Wait 90 seconds, then run `session start` once: an earlier try
starts the wait again.

## Configure Vibe's identity hooks

Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/work-with-cli)
(qualified with version 3.2.7) and configure its models in Vibe's own
configuration. [`harnesses.vibe.model`](../reference/configuration.md#model-and-effort) can choose
one of them for new sessions. `session start` passes `COORDINATION_KIT_ROOT` and
`COORDINATION_KIT_VIBE_ADDRESS` to the session and leaves the other settings to Vibe.

Add the following entries to Vibe's existing user `hooks.toml` (normally
`~/.vibe/hooks.toml`, or under `VIBE_HOME` if set). Keep existing entries.
A trusted project's hook with the same name takes precedence, so keep
this name unique. See [Vibe hooks](https://docs.mistral.ai/vibe/code/cli/hooks).

```toml
[[hooks]]
name = "coordination-kit-vibe-start"
type = "session_start"
command = '''
if [ -n "${COORDINATION_KIT_ROOT:-}" ] && \
   [ -n "${COORDINATION_KIT_VIBE_ADDRESS:-}" ] && \
   [ -n "${TMUX_PANE:-}" ]; then
  exec node "$COORDINATION_KIT_ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$COORDINATION_KIT_ROOT" session join "$COORDINATION_KIT_VIBE_ADDRESS" --vibe-hook >/dev/null
fi
'''

[[hooks]]
name = "coordination-kit-vibe-end"
type = "session_end"
command = '''
if [ -n "${COORDINATION_KIT_ROOT:-}" ] && \
   [ -n "${COORDINATION_KIT_VIBE_ADDRESS:-}" ] && \
   [ -n "${TMUX_PANE:-}" ]; then
  exec node "$COORDINATION_KIT_ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$COORDINATION_KIT_ROOT" session end "$COORDINATION_KIT_VIBE_ADDRESS" >/dev/null
fi
'''
```

The start hook proves the native session, its process and its directory, and the
end hook ends that proof. After Vibe's `/clear` they record the new conversation.
A resumed Vibe conversation can keep its earlier saved directory. Vibe's `/cd`
within the working directory is supported.

## Set up Pi Roam

One server serves all workspaces, with one page and one sign-in. When it already serves another
workspace, only step 4 is left.

1. Choose the server. `default` is the one that plain `pi-roam` starts. For a separate server, set
   [`harnesses.pi-roam.server`](../reference/configuration.md#launch) to another name.
2. Start it with `pi-roam start --pi SERVER`, open the page it prints, sign in to a
   model provider there, and choose a model in the server's Session defaults or in
   [`harnesses.pi-roam.model`](../reference/configuration.md#model-and-effort). Without either,
   `start` creates no session. Pi Roam does not use the sign-ins of the `pi` program.
3. Install the plugin from the root of one workspace. A second copy, from another root, turns the plugin off
   for all of them:

   ```sh
   pi-roam plugin install "$(npx --no-install coordination-kit harness extension pi-roam)" --pi SERVER
   ```

4. Run `coordination-kit session start --harness pi-roam`.

### Required metadata and breaking scope

Create sessions through `coordination-kit session start --harness pi-roam` so the socket writes valid
metadata. A session without that metadata is refused, including one created only on the page. Valid metadata
is now required for worker bash, wake relay and socket create/enable. This is an intentional breaking change:
older kits, older plugins and existing sessions without valid metadata are refused. No legacy worker, relay,
socket create/enable or launcher fallback remains, and existing sessions are not backfilled. Use the current
kit and plugin together, and recreate sessions that lack valid metadata.

`readCoordinationRoot` returns valid metadata or throws, never undefined. Empty, filtered-empty, failed, loading
and stale-unknown list outcomes fail closed. Visible ThingsList rows remain caller-filtered and cannot prove that
no hidden second root exists. This is not a complete uniqueness proof, a complete fix for the original
hazard, or a trusted unfiltered existence proof.
Pending sessions get no bash export or wake relay. See the
[Pi wake relay reference](../reference/messages.md#pi-wake-relay) for the confirmation rules.

The page shows the sessions of each workspace in Pi Roam projects of their own: one named after the workspace,
and one for each project with several roles. Two workspaces with an equal project name get two Pi Roam projects
with that name, each in its own folder.

### Create, enable and move

`create` requires `workspaceRoot`. The socket validates it, creates a model-null SessionWorkspace, writes and
reads back pending metadata, and answers with `deferred: true`. Exact `deferred: true` is required and selects
create, registry join, then enable. Absent, false, malformed and unknown replies are refused before join; no unknown-op
reclassification occurs. Create and enable are serialized, and enable is idempotent across the implemented
AgentKind state matrix.

Both live and archived sessions count as duplicate names in the selected target project. A duplicate observed
by the check is refused before Project or Session creation. This prevents a later CLI attempt from
second-creating after a pre-membership failure. Choose another name in that project before retrying. An archived
session blocks same-name recreation until permanent removal; archive is not permanent deletion. The archived-name
block is distinct from best-effort pre-join cleanup.

Root and duplicate checks are separate from Project or Session creation. Socket create/enable calls are
serialized, but external Pi Roam writers can race the check-and-make sequence. The guards do not eliminate that
race, and creation remains non-atomic.

Operation deadlines and connection abort are best-effort cooperative cancellation. Arbitrary non-cooperative
active work can still commit after its caller leaves, and a non-cooperative predecessor can leave the queue
blocked. They do not provide complete cancellation.

Same-root folder moves may continue. Cross-root moves are refused because metadata is authoritative at creation
time. Use the manual remove/recreate procedure below to change roots.

Pending sessions get no bash export or wake relay. Enabled metadata has `model: null`. Socket enable uses
present metadata and AgentKind state. Worker bash independently requires confirmation of matching, non-null
AgentKind and SessionSettings models before export, and wake relay independently requires confirmation of a
matching, non-null worker-reported model before use. The fail-closed metadata guarantee applies after enable
succeeds. There is no `creationKey` or change to public list or session JSON.

### Recover an incomplete Pi Roam session

Creation is not atomic. Unknown later sessions do not automatically enable or retry, and post-join interruption
has no automatic recovery. No archive follows deferred join or uncertain join. The socket never permanently
deletes a session.

| Stop point                                                   | Existing behaviour                                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Ordinary pre-join socket metadata or readback failure        | The socket uses best-effort archive, not permanent deletion.                                            |
| Hard crash between the SessionWorkspace and metadata commits | An unregistered null-model orphan can remain.                                                           |
| Deferred join, uncertain join or post-join interruption      | No archive follows. A later unknown session does not automatically enable. Manual recovery is required. |

If a pre-join archive fails or the incomplete session remains, recover it manually:

1. Permanently remove the incomplete session in Pi Roam. This includes an unregistered null-model orphan; the
   socket cannot permanently delete it for you.
2. Clean any registry membership with `coordination-kit session remove ADDRESS --harness pi-roam`.
3. Recreate the session with `coordination-kit session start ADDRESS --harness pi-roam`.

### Restore a Pi Roam session

`enabledRoot` metadata preflight still refuses pending, missing or malformed metadata before mutation.
After that preflight, automated socket restore may mutate before AgentKind liveness is verified. This
accepted residual risk is not a zero-mutation or atomic restore guarantee.

If AgentKind discovery or post-restore verification fails or ends, the original cause is returned with
guidance for manual permanent removal, registry cleanup and recreation. No automatic re-archive occurs.
Use the recovery procedure above after such a failure.

Subsequent `list` and launch operations refuse an invalid restored session rather than reporting it
healthy. A valid enabled restore succeeds. Manual Pi Roam restoration is likewise not atomic with
verification.

### Move to another root

Cross-root moves are refused because metadata is authoritative at creation time. To change roots manually:

1. Permanently remove the session in Pi Roam.
2. Clean its old registry membership with
   `coordination-kit --root OLD session remove ADDRESS --harness pi-roam`.
3. Recreate it at the destination with
   `coordination-kit --root NEW session start ADDRESS --harness pi-roam`.

### Update the plugin

After a change to the plugin code in the workspace that the plugin came from, run
`pi-roam plugin off andornaut.coordination-kit` and then
`pi-roam plugin on andornaut.coordination-kit`, with `--pi SERVER` for a named server. Tested on Pi Roam 1.11.0,
this loads the new plugin code without a server restart. `pi-roam apply` does not load changes under
`node_modules`. Other commands use a changed `dist/cli.js` on their next invocation, and each `wake stream`
relay replaces itself on a timed poll, so those CLI changes need no plugin restart.

Before you delete that workspace, remove its plugin folder with `pi-roam plugin remove`, and install the plugin
from another one.

When a systemd user unit runs the server and you need to restart the server, use
`systemctl --user restart UNIT` instead of `pi-roam restart`. The second starts a server outside the unit, and
the unit then fails in a loop.

The kit starts the server when it does not run, and never stops or restarts it. Use `pi-roam status --pi SERVER` for
the server and its version, and `coordination-kit status` for the sessions.
