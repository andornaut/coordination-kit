# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit crews. Each command of a session's bash tool
gets `PI_ROAM_SESSION_ID`, the session's ID, so `coordination-kit` commands act as that session.
The server part delivers each Coordination Kit wake of a session that joined a crew to the session
as an input. A Unix socket in the server's data folder, which only its user can open, lets
Workspace Kit create, list, name, archive and restore sessions. Coordination Kit ships this folder;
`coordination-kit harness extension pi-roam` prints its path. Install it with
`pi-roam plugin install FOLDER --yes`. One server serves one Coordination Kit root: Pi Roam turns
off a plugin that two folders install, so run each workspace on its own server, `pi-roam --pi NAME`.
