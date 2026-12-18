// Scripted Codex native state for delivery cases: per-thread status, latest turn, item history,
// queue pages and child inventories. It answers no turn/steer or turn/start.
import type { CodexSocket } from "./codex-socket.ts";

type Params = Record<string, unknown>;
type Page = unknown;

interface ThreadModel {
  status: Record<string, unknown>;
  turn: { id: string; status: string; [key: string]: unknown } | null;
  /** Extra thread/read fields (id, updatedAt, parentThreadId, source). */
  read: Record<string, unknown>;
  canAcceptDirectInput: boolean;
  /** thread/queue/list pages, indexed by cursor (undefined cursor is page 0). */
  queue: (params: Params) => Page;
  /** thread/items/list pages. */
  items: (params: Params) => Page;
}

/** A two-page queue holding a private payload. */
function twoPageQueue(params: Params): Page {
  if (params.cursor) {
    return {
      data: [{ id: "queue-two", clientUserMessageId: "user-two", input: ["private user content"] }],
    };
  }
  return {
    data: [{ id: "queue-one", clientUserMessageId: "user-one", input: ["private user content"] }],
    nextCursor: "next",
  };
}

export class NativeWorld {
  readonly threads = new Map<string, ThreadModel>();

  thread(id: string): ThreadModel {
    let model = this.threads.get(id);
    if (!model) {
      const created: ThreadModel = {
        status: { type: "active", activeFlags: [] },
        turn: { id: "turn-one", status: "inProgress" },
        read: {},
        canAcceptDirectInput: true,
        queue: twoPageQueue,
        items: () => ({
          data: created.turn
            ? [
                {
                  turnId: created.turn.id,
                  item: { id: "message", type: "agentMessage", questions: null },
                },
              ]
            : [],
        }),
      };
      model = created;
      this.threads.set(id, model);
    }
    return model;
  }

  install(socket: CodexSocket): this {
    const threadOf = (params: Params) => this.thread(String(params.threadId));
    socket.on("thread/queue/list", (params: Params) => threadOf(params).queue(params));
    socket.on("thread/items/list", (params: Params) => threadOf(params).items(params));
    socket.on("thread/read", (params: Params) => {
      const model = threadOf(params);
      return {
        thread: {
          status: model.status,
          canAcceptDirectInput: model.canAcceptDirectInput,
          ...model.read,
        },
      };
    });
    socket.on("thread/turns/list", (params: Params) => {
      const turn = threadOf(params).turn;
      return { data: turn ? [turn] : [] };
    });
    socket.on("thread/list", () => ({ data: [], nextCursor: null }));
    return this;
  }
}
