# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit roles. Each command of a session's bash tool
gets `PI_ROAM_SESSION_ID`, the session's ID, so `coordination-kit` commands act as that session.
The server part delivers each Coordination Kit wake of a session that joined a role to the session
as an input. A Unix socket in the server's data folder, which only its user can open, lets
the `address` commands create, list, name, archive and restore sessions. Coordination Kit ships this folder;
`coordination-kit harness extension pi-roam` prints its path. Install it with
`pi-roam plugin install FOLDER --yes`. The server serves the root that holds the package's
`node_modules`, or the absolute path that `COORDINATION_KIT_PI_ROAM_ROOT` names in the server's
environment. After a new package version or a change of that variable, run `pi-roam restart` in a
shell with the variable as intended; `pi-roam apply` keeps the running plugin code. One server
serves one Coordination Kit root: Pi Roam turns off a plugin that two folders install, so run each
workspace on its own server, `pi-roam --pi NAME`.
