# Coordination Kit

Install the plugin once per Pi Roam server. Follow [Set up Pi Roam](../../docs/guides/run-sessions.md#set-up-pi-roam)
to find the latest release tag, install `git:github.com/andornaut/coordination-kit@vX.Y.Z` or switch tags.
Pi Roam rejects a second source with the same plugin name.

One server can serve all your workspaces. The plugin finds each session's workspace from its folder and
runs the CLI pinned in that workspace's `node_modules`. With `"kit": "path"`, it looks for the user's
`coordination-kit` command in `searchPath`, `PATH` and the usual folders. If the configured copy is missing,
the plugin rejects that workspace. Update each workspace's pinned kit separately.
Its release must be that of the plugin, or the kit refuses to manage sessions on the server.

The plugin connects Pi Roam to the kit in three ways.

- Programs started by a session get `PI_ROAM_SESSION_ID` so commands act as that session.
- The server delivers wake notices as input to sessions that have joined a role.
- A Unix socket in the server's data folder is accessible only to its user. Through it, the kit can create,
  list, name, move, archive and restore sessions. It can also set the workspace project's name, folder,
  default model and effort, and have a model review a work item. A review has a session of its own, which
  the plugin removes when the review ends, or at the next start of a server that stopped during it.
