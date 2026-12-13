# Review

The [review route](../reference/review.md#review-route) names the host app and target roles.
When the host app's runner reaches a configured `wakeMinutes` slot, this kit composes the review and records
it for that app's `reports.recipient`. Each app's event messages go to its own `reports.recipient`. A
held route, or no route, delivers no scheduled review.

Review briefs and event messages live in the coordination store. The Claude channel watches a
wake file. Codex receives a guarded notice through the control socket. Recipients collect and
record handling of exact originals in the store. Unavailable native capabilities stay
explicitly unknown and are never reported as an empty queue or as clearance.

Reference: [review](../reference/review.md), [commands](../reference/commands.md#command-semantics).

## Native provider capabilities

| Provider         | Read-only queue inventory                                                                                                                                                   | Live question display and answers                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex app-server | `thread/queue/list` can inspect an exact registered conversation or a worker with current parent lineage. A bounded or refused read leaves coverage partial or unavailable. | The owning client receives `item/tool/requestUserInput`. `serverRequest/resolved` also occurs on cleanup. A separate observer lacks the owning client's display and explicit response provenance. |
| Claude Code      | The Coordination Kit channel reports its binding and wakes. It exposes no read-only conversation queue inventory.                                                           | `AskUserQuestion` hooks expose invocation and results. A hook can supply answers directly, so a successful result alone cannot establish native display or human provenance.                      |

Durable inbox counts and owner-bound questions are available on both harnesses. Report them
alongside the native observations independently of whether the provider exposes live visibility.
Use a question's exact ID, options, and explicit user reply when recording a decision.

Protocol references are the [Codex app-server events](https://learn.chatgpt.com/docs/app-server)
and [Claude Code hooks](https://code.claude.com/docs/en/hooks#tools-that-require-user-interaction).

## Work items

| ID      | Title                                                  | Link                                                                                       |
| ------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| ck-0006 | Track Claude worker lineage                            | [ck-0006.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0006.md) |
| ck-0021 | Correct scheduled review decision and worker coverage  | [ck-0021.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0021.md) |
| ck-0025 | Reserve review capacity for worker evidence            | [ck-0025.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0025.md) |
| ck-0026 | Consolidate routine departure notices                  | [ck-0026.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0026.md) |
| ck-0061 | Restore bounded native worker visibility in reviews    | [ck-0061.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0061.md) |
| ck-0097 | Continue bounded native worker coverage across slots   | [ck-0097.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0097.md) |
| ck-0098 | Report exact question evidence during reviews          | [ck-0098.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0098.md) |
| ck-0133 | Qualify native review queue and question evidence      | [ck-0133.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0133.md) |
| ck-0134 | Route coordination notices from actionable transitions | [ck-0134.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0134.md) |
| ck-0147 | Sweep guarded unread work at eligible boundaries       | [ck-0147.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0147.md) |
| ck-0151 | Migrate review receipts into Coordination Kit state    | [ck-0151.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0151.md) |
| ck-0153 | Document the one-shot review scheduler contract        | [ck-0153.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0153.md) |
| ck-0164 | Prioritize actionable scheduled review items           | [ck-0164.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0164.md) |
