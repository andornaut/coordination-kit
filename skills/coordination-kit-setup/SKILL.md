---
name: coordination-kit-setup
description: Set up Coordination Kit in a project, or add to a workspace that has it. Use when the user wants agents such as Claude Code, Codex, Vibe or Pi to work on one or more projects in tmux sessions, wants to start a new project that way, or wants to add a project, a role or a harness to a workspace, bring in a project of another workspace, or upgrade the kit. Not for daily use, which `coordination-kit help` covers.
---

# Set up Coordination Kit

Lead the user from their project to running agent sessions. The kit's commands do the work. Your part is
to look, ask little, run them and explain the result in plain words.

- **Project**: a Git repository that agents work on.
- **Role**: what sessions of a project are responsible for, such as `review`. A project has one role without a
  name unless the user wants several.
- **Session**: one agent at a project or role, in its own tmux window.
- **Workspace**: the projects that one `coordination-kit.json` lists. The first project holds it, and is its root.

Ask each question, also for the confirmation, with a call of your harness's question tool. A question
written in a reply does not open one:

- Claude Code: `AskUserQuestion`
- Codex: `request_user_input`
- Mistral Vibe: `ask_user_question`
- Pi Roam: in `codemode`, run `await tools.pi__things__workspace__ask({ question, choices, why })` once
  for each question, with 2 to 10 choices. It returns a receipt. The answer arrives later as a message:
  wait for it.

Ask in the reply only if none is available. In a subagent, return the questions to the parent agent instead.

## 1. Look

Find out yourself what the machine can tell. Change nothing yet.

- Tools: Node.js 26.15.1 or later, npm, Git, tmux and, on Linux only, `flock`. If one is missing, say how to install it on
  this system and stop until it is there.
- Git's `user.name` and `user.email`, because you will commit. If one is not set, ask the user for it.
- Harnesses on `PATH`: `claude`, `codex`, `vibe`, `pi` and `pi-roam`.
- The project: the working directory, or what the user named. It has to be a primary Git checkout.
- A workspace: `coordination-kit.json` or `.coordination-kit/workspace.json` in the project. The second names the
  folder of its workspace in `root`. If there is one, run `npx --no-install coordination-kit check` and
  `npx --no-install coordination-kit status` in that folder and use it. If `status` lists a session as
  `blocked`, settle that with the user before you add anything. To upgrade, go to [Upgrade](#upgrade).

## 2. Ask

Ask only what is still open, at most four questions at once, each with a recommended answer:

| Question                                                                              | Recommend                                                                     |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Which project? An existing folder, or a new one and its name                          | The project in the working directory                                          |
| One agent for the project, or several roles? Which ones?                              | One agent. Roles suit work that differs in kind, such as `build` and `review` |
| Which harness?                                                                        | The one that you run in                                                       |
| Which permission mode? `auto` asks the user before risky actions. `bypass` never asks | The `launch.mode` of the user's own defaults (step 4.6), else `auto`          |

In an existing workspace, ask only about what is added. Do not ask about more projects: they can be added at any
time. When the user names several, the first holds the workspace. Offer a folder of its own for it only when the
projects are equal, or when the first is public and should not list the others.

## 3. Confirm

Show one short summary: the projects with their roles, the harness and permission mode, new folders and
repositories, and that you commit the files that the setup writes. Wait for the user's yes. It
covers steps 4 and 5, but not folder trust or a remote repository.

## 4. Set up

1. For a new project, create the folder, run `git init -b main`, add a `README.md` with one line on its purpose, and
   commit it.
2. In the project that holds the workspace, unless it has the kit already, add the lines `/.*-kit/` and
   `/node_modules/` to `.gitignore` where they are missing. Then run:

   ```sh
   npm install --save-dev --ignore-scripts \
     https://github.com/andornaut/coordination-kit/releases/download/v0.45.0/coordination-kit-0.45.0.tgz
   npx --no-install coordination-kit init
   ```

   For several roles from the start, add `--role build --role review` to `init`. The first is the default, which
   gets the messages that name only the project.

3. For each further project, `npx --no-install coordination-kit project add PATH`, with the same `--role` options. If it
   refuses with `project-root-conflict`, the project is in another workspace. Ask the user before you add `--move`, which
   brings it over with its sessions, messages and work, and needs its sessions stopped. If this or `init` refuses with
   `name-taken`, another workspace has a project of that name: ask the user for another one, and give it with
   `--project ID`.
4. For a role of a project that is there, `npx --no-install coordination-kit role add PROJECT/ROLE`. The present role of
   a project without named roles is then called `main`, or as it was before
   its other roles were removed.
5. Write the instructions of each new role in the file that the command lists, `docs/roles/ROLE.md`: what the role
   does, what it leaves to others, and to whom it hands its work. Five to ten lines, from what the user told you.
6. Set `"launch": { "mode": "auto" }` or `"bypass"` in `coordination-kit.json` only when the user's choice differs from
   the `launch.mode` of their own defaults in `~/.config/coordination-kit/config.json`, or from `auto` without that file.
   Pi and Pi Roam always run without prompts.
7. Run `npx --no-install coordination-kit check`. `remote-missing` is no obstacle: only publishing needs a Git remote.
   Offer to create one, and do so only if the user agrees and says whether it is private. For `branch-unresolved`, run
   the command that the message names. Fix any other problem first; its message names the fix.
8. Commit the files that the commands list, `package.json`, `package-lock.json`, `.gitignore` and your edits, each
   in its own repository. Commit nothing else. Push only if the user asked for it or their instructions say so.

Write no other settings by hand when a command does it.

## 5. Start

1. Vibe and Pi Roam need a setup of their own first. For Vibe, add its
   [identity hooks](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/run-sessions.md#configure-vibes-identity-hooks)
   to the user's `hooks.toml`, once the user agrees. For Pi Roam, follow
   [its setup](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/run-sessions.md#set-up-pi-roam).
   The user signs in to the model provider on its page.
2. If the user wants to go on in your own session, which they opened themselves, join it before you start others: run the
   line that `init` or `project add` printed, `... session join PROJECT`, and follow what it prints. `session start` would
   create a second session there instead. If `status` then reports `group-unverified` for your session, run the
   `session regroup` command that it names. The kit does it once your turn has ended, so do not wait for it.
   If it reports your session as `unknown`, ask the user to exit it and run `npx --no-install coordination-kit session start`
   in the folder that holds the workspace, which resumes this conversation where the kit can wake it.
3. Run `npx --no-install coordination-kit service show`. When no wake service answers and the user has Claude, Pi or Pi Roam
   sessions, ask whether to install it, one for all their workspaces, and follow
   [its setup](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md#run-the-wake-service).
   Without it, sessions do not hear of new messages.
4. Run `npx --no-install coordination-kit session start --harness HARNESS`. It creates a session at each address that has
   none of that harness.
5. On `directory-not-trusted`, ask the user whether they trust the listed folders with any skills and
   plugins in them. Only if they agree, run the command that the message prints. Never answer a trust
   prompt in a pane yourself.
6. Run `npx --no-install coordination-kit status`, and report any problem as it is.

## 6. Hand over

Tell the user, with the real names:

- how to open the sessions, with the commands that `session start` printed under "Next"; `Ctrl-b n` goes to the
  next window. Pi Roam sessions are on its page instead;
- that they now work in those sessions, and can simply tell an agent what they want, also to pass
  something on to another role or project;
- these commands, run in the folder that holds the workspace:

| Command                                                | Use                                              |
| ------------------------------------------------------ | ------------------------------------------------ |
| `npx --no-install coordination-kit status`             | See what runs and what waits for an answer       |
| `npx --no-install coordination-kit session start`      | Bring every session back, such as after a reboot |
| `npx --no-install coordination-kit session stop --all` | Stop everything; conversations are kept          |

Any other agent that the user opens outside `session start` knows nothing of the kit. Give the user the line for it that `init` and
`project add` print, `Run ... session join PROJECT and follow what it prints`.

Add that this text also serves to add a project, a role or a harness later, and to upgrade the kit. They can tell any
agent in the workspace:

```text
Read https://raw.githubusercontent.com/andornaut/coordination-kit/main/skills/coordination-kit-setup/SKILL.md and add a project to my workspace.
```

Offer
[Delivery Kit](https://github.com/andornaut/delivery-kit#readme) only if the user asked for scheduled or
checked delivery.

## Upgrade

1. A restart ends every running session once it is idle and resumes its conversation. Ask for the user's yes. If your own
   session belongs to this workspace, the kit restarts it once your turn has ended, so commit (step 3) before you restart.
2. In the folder that holds the workspace, run the `init` of the new release, and restart:

   ```sh
   npx --yes --ignore-scripts \
     https://github.com/andornaut/coordination-kit/releases/download/v0.45.0/coordination-kit-0.45.0.tgz init
   npx --no-install coordination-kit check
   npx --no-install coordination-kit session restart --all
   ```

   For a changed configuration format, a managed delivery runner, a newer Delivery Kit or Pi Roam, follow
   [Upgrade](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/operations.md#upgrade). If `init`
   refuses or fails for another reason, report the reason as it is.

3. Commit `package.json`, `package-lock.json` and `coordination-kit.json`.
