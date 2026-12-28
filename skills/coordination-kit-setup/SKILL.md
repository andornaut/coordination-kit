---
name: coordination-kit-setup
description: Set up Coordination Kit in a project, or add to a workspace that has it. Use when the user wants agents such as Claude Code, Codex, Vibe or Pi to work on one or more projects in tmux sessions, wants to start a new project that way, or wants to add a project, a role or a harness to a workspace, bring in a project of another workspace, or upgrade the kit. Not for daily use, which `coordination-kit instructions show use` covers.
---

# Set up Coordination Kit

The kit prints its own instructions for this. To read them, which changes nothing in the project:

1. Check that `node --version` is 26.15.1 or later and that `npm` is there. If not, say how to install them on this
   system, and stop until they are there.
2. Run this, and follow what it prints:

   ```sh
   npx --yes --ignore-scripts \
     https://github.com/andornaut/coordination-kit/releases/download/v0.46.0/coordination-kit-0.46.0.tgz \
     instructions show setup
   ```

If the command cannot run or fails, say so with its error, and stop. Do not set up the kit without its instructions.
