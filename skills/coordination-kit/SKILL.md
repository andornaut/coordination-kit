---
name: coordination-kit
description: Use Coordination Kit to exchange messages and share work between local Claude Code, Codex, Grok Build, Vibe, Pi and Pi Roam sessions. Use when the user wants to contact an agent, project, role or workspace, assign a one-off task in another harness, check activity, or start, stop, restart or move sessions. Also use to set up or upgrade the kit, add projects, roles or harnesses, or move a project between workspaces.
---

# Coordination Kit

Read and follow the kit's guide for the task.

- Run `coordination-kit instructions show use` for messages, one-off tasks, status and sessions.
- Run `coordination-kit instructions show setup` to set up, expand or upgrade a workspace.

For `coordination-kit`, substitute the first available command below.

1. The exact command in the startup instructions that the kit gave you.
2. `coordination-kit`, when it is on `PATH`.
3. `npx --no-install coordination-kit`, in a folder with a `coordination-kit.json`.
4. If none is available, use Node.js 26.15.1 or later with npm to print the latest release's setup guide.
   This installs nothing in the project.

   ```sh
   tag=$(basename "$(curl -fsSLo /dev/null -w '%{url_effective}' https://github.com/andornaut/coordination-kit/releases/latest)")
   npx --yes --ignore-scripts \
     "https://github.com/andornaut/coordination-kit/releases/download/$tag/coordination-kit-${tag#v}.tgz" \
     instructions show setup
   ```

If a command fails, say so with its error. Do not set up or use the kit without its guide.
