# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit roles. Each command of a session's bash tool
gets `PI_ROAM_SESSION_ID`, the session's ID, so `coordination-kit` commands act as that session.
The server part delivers each Coordination Kit wake of a session that joined a role to the session
as an input. A Unix socket in the server's data folder, which only its user can open, lets
Coordination Kit create, list, name, move, archive and restore sessions. Coordination Kit ships this folder;
`coordination-kit harness extension pi-roam` prints its path. Install it with
`pi-roam plugin install FOLDER --yes`. One server serves every workspace: the plugin finds the
workspace of each session from the session's folder. Install only one copy, because Pi Roam refuses
both folders when they claim the same plugin name. After a new package in the same folder, run
`pi-roam plugin off andornaut.coordination-kit` and then
`pi-roam plugin on andornaut.coordination-kit`, with `--pi NAME` for a named server.
`pi-roam apply` does not load the new code, because Pi Roam ignores changes under `node_modules`.
