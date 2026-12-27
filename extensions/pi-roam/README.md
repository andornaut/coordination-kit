# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit roles. Each command of a session's bash tool
gets `PI_ROAM_SESSION_ID`, the session's ID, so `coordination-kit` commands act as that session.
The server part delivers each Coordination Kit wake of a session that joined a role to the session
as an input. A Unix socket in the server's data folder, which only its user can open, lets
Coordination Kit create, list, name, move, archive and restore sessions. The plugin runs the CLI pinned in each workspace's `node_modules` and refuses a root without that kit.
Install it from `git:github.com/andornaut/coordination-kit@main` with
`pi-roam plugin install git:github.com/andornaut/coordination-kit@main --yes`. One server serves every
workspace: the plugin finds the workspace of each session from the session's folder. Install only one copy,
because Pi Roam refuses two sources when they claim the same plugin name. After the git source changes, run
`pi-roam plugin update git:github.com/andornaut/coordination-kit@main`, and update each workspace's pinned kit
separately. Add `--pi NAME` to either command for a named server.
