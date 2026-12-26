# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit roles. Each command of a session's bash tool gets
`PI_ROAM_SESSION_ID` only with valid root metadata, so `coordination-kit` commands act as that session.
The server part delivers each Coordination Kit wake of a session that joined a role to the session as
an input only with valid root metadata.

## Install

`coordination-kit harness extension pi-roam` prints the plugin folder. Install it with
`pi-roam plugin install FOLDER --yes`. One server serves every workspace. Installing a second copy
from another root turns the plugin off for both, so install it from one workspace only.

After a change to the plugin code, run `pi-roam plugin off andornaut.coordination-kit` and then
`pi-roam plugin on andornaut.coordination-kit`, with `--pi SERVER` for a named server. Tested on Pi
Roam 1.11.0, this loads the new plugin code without a server restart. Other commands use a changed
`dist/cli.js` on their next invocation, and `wake stream` replaces itself on a timed poll, so those CLI
changes need no plugin restart. `pi-roam apply` does not load changes under `node_modules`. See
[Set up Pi Roam](../../docs/guides/run-sessions.md#set-up-pi-roam) for server and systemd details.

## Required root metadata

This is an intentional breaking change. Valid metadata is required for worker bash, wake relay and
socket create/enable. Older kits, older plugins and existing sessions without valid metadata are
refused. No legacy worker, relay, socket create/enable or launcher fallback remains, and existing
sessions are not backfilled.

- One plugin-owned Coordination Kit root thing/value per two-phase session workspace stores only the
  canonical `workspaceRoot` and `model`. A pending root's metadata `model` is non-null. Enabled
  metadata has `model: null`.
- Only trusted socket code makes the root thing. Viewer receives read and Admin receives
  `markEnabled`. The thing has no public make, key or remote-query capability. No upstream Pi Roam
  change is needed.
- `readCoordinationRoot` returns valid metadata or throws, never undefined. Empty, filtered-empty,
  failed, loading and stale-unknown list outcomes fail closed.
- Visible ThingsList rows remain caller-filtered and cannot prove that no hidden second root exists.
  This is not complete uniqueness, a complete fix for the original hazard, or a trusted unfiltered
  existence proof.

## Creation and moves

- `create` requires `workspaceRoot`. The socket validates it, creates a SessionWorkspace with model
  null, immediately writes and reads back pending metadata, and answers with `deferred: true`. Exact
  `deferred: true` is required and selects create, registry join, then enable. Absent, false, malformed and
  unknown replies are refused before join; no unknown-op reclassification occurs. Create and enable
  are serialized, and enable is idempotent across the implemented AgentKind state matrix.
- Both live and archived sessions count as duplicate names in the selected target project. A duplicate
  observed by the check is refused before Project or Session creation. This prevents a later CLI attempt
  from second-creating after a pre-membership failure. An archived session blocks same-name recreation
  until permanent removal; archive is not permanent deletion. The archived-name block is distinct from
  best-effort pre-join cleanup.
- Root and duplicate checks are separate from Project or Session creation. Socket create/enable calls are
  serialized, but external Pi Roam writers can race the check-and-make sequence. The guards do not
  eliminate that race, and creation remains non-atomic.
- Operation deadlines and connection abort are best-effort cooperative cancellation. Arbitrary
  non-cooperative active work can still commit after its caller leaves, and a non-cooperative predecessor
  can leave the queue blocked. They do not provide complete cancellation.
- Same-root folder moves may continue. Cross-root moves are refused because metadata is authoritative
  at creation time. Remove and recreate the session at the destination root instead.
- Existing-project reuse keeps the project's own folder and checks its confirmed root and machine.
  Authoritative `workspaceRoot` guides reuse. Request `projectFolder` is used when creating a new
  project. The created session's `folder` must independently resolve to that root. Null, failed or
  mismatched roots never reuse a project.
- There is no `creationKey` or change to public list or session JSON.

## Confirmation and recovery

- Socket enable uses present metadata and AgentKind state. Worker bash always unsets ambient
  `COORDINATION_KIT_ROOT` and caller variables and exports shell-quoted session and root values only after
  metadata confirmation and matching, non-null AgentKind and SessionSettings models. Pending sessions get
  no bash export.
- Wake relay discovers each session's workspace from confirmed `workspaceRoot` metadata, not its folder,
  and independently requires confirmation of a matching, non-null worker-reported model before use. Pending
  sessions get no wake relay. Relay children scrub ambient root and caller identity and receive only
  confirmed roots. No location-derived fallback remains. Per-session relay failures are reported once and
  isolated, so healthy sessions continue.
- Creation is not atomic. Ordinary pre-join socket metadata or readback failure uses best-effort
  archive, not permanent deletion. A hard crash between the SessionWorkspace and metadata commits can
  leave an unregistered null-model orphan. No archive follows deferred join or uncertain join. Later
  unknown sessions do not automatically enable or retry. Post-join interruption requires manual
  permanent removal, registry cleanup and recreation; the socket never permanently deletes a session.

## Restore

`enabledRoot` metadata preflight still refuses pending, missing or malformed metadata before mutation.
After that preflight, automated socket restore may mutate before AgentKind liveness is verified. This
accepted residual risk is not a zero-mutation or atomic restore guarantee.

If AgentKind discovery or post-restore verification fails or ends, the original cause is returned with
guidance for manual permanent removal, registry cleanup and recreation. No automatic re-archive occurs.

Subsequent `list` and launch operations refuse an invalid restored session rather than reporting it
healthy. A valid enabled restore succeeds. Manual Pi Roam restoration is likewise not atomic with
verification.

See [recovery instructions](../../docs/guides/run-sessions.md#recover-an-incomplete-pi-roam-session)
and the [socket and relay reference](../../docs/reference/messages.md#pi-wake-relay).
