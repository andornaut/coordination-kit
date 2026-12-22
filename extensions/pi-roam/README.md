# Coordination Kit

Lets Pi Roam sessions take part in Coordination Kit crews. Each command of a session's bash tool
gets `PI_ROAM_SESSION_ID`, the session's ID, so `coordination-kit` commands act as that session.
The server part delivers each Coordination Kit wake of a session that joined a crew to the session
as an input. Coordination Kit ships this folder; `coordination-kit harness extension pi-roam`
prints its path.
