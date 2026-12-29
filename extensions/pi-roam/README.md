# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit roles. Every program that a session starts gets
`PI_ROAM_SESSION_ID`, the session's ID, so `coordination-kit` commands act as that session. The server part delivers
each Coordination Kit wake of a session that joined a role to the session as an input. A Unix socket in the server's
data folder, which only its user can open, lets Coordination Kit create, list, name, move, archive and restore sessions,
and set the model and effort in the Session defaults of a workspace's project, its folder and its name. The plugin runs the CLI pinned in each
workspace's `node_modules`, or the user's `coordination-kit` command with `"kit": "path"`, found through `searchPath`, `PATH`
and the usual folders, and refuses a root without that kit. Install it from
`git:github.com/andornaut/coordination-kit@vX.Y.Z` by following
[Set up Pi Roam](../../docs/guides/run-sessions.md#set-up-pi-roam), which gives the install command, how to find the latest tag and
how to move to a new one. One server serves every workspace: the plugin finds the workspace of each session from the
session's folder. Install only one copy, because Pi Roam refuses two sources when they claim the same plugin name.
Update each workspace's pinned kit separately. Add `--pi NAME` to the commands in that guide for a named server.
