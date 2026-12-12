# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

`@andornaut/coordination-kit` provides durable task tracking, messaging and session coordination
for standalone repositories and shared app, game and kit workspaces.

<a id="install-and-pin"></a>
<a id="start-an-assigned-task"></a>
<a id="find-work-by-description"></a>
<a id="clean-up-agent-owned-resources"></a>

- [Set up Coordination Kit](docs/guides/getting-started.md) for a standalone Git repository or a shared workspace.
- [Join an existing workspace](docs/guides/getting-started.md#join-an-existing-workspace) from your registered session.
  Use the coordinator's pinned CLI, confirm your role with `session start`, and read your messages
  with `inbox --include-body`. After handling a message, record its disposition by ID.

<a id="usage"></a>
<a id="documentation"></a>

- [Documentation index](docs/README.md) maps the guides, design and work records.
- [CLI commands](docs/reference/commands.md) covers invocation, task lookup, and skill setup.
- [Coordination store](docs/reference/store.md) describes messages, work, approvals, holds and recovery.

<a id="developing"></a>
<a id="source-layout"></a>
<a id="compatibility-and-releases"></a>

- [Development and releases](docs/guides/development.md) covers checks, source layout, packaging, and release gates.

## Licence

[MIT](LICENSE).
