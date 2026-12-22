// The private socket of Workspace Kit: it creates, lists, names, archives and restores the sessions of
// this server. The socket lies in the server's data folder, which only its user can open. A connection
// sends one JSON line and gets one back: {"ok":true,"root",...} or {"ok":false,"error"}.
//
//   {"op":"create","project","folder","name"}   {"session"}: a session in FOLDER, in the project PROJECT
//   {"op":"list","sessions":[ID...]}            {"sessions":[{"session","name","state"}]}, the state
//                                               idle, working, archived or missing
//   {"op":"name","session","name"}
//   {"op":"archive","session"}                  stops its turn first
//   {"op":"restore","session"}
import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

import {
  type Context,
  contribute,
  type Ctx,
  type FacetHost,
  type PiRoamPrincipal,
  reportError,
  SelectionList,
  type SessionId,
  sessionOf,
  sleep,
  withTicks,
  Workspace,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
  makeWorkspace,
  OneThing,
  serveSelections,
  ServerRuntime,
  Things,
} from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

import { coordinationKitPlugin } from "./plugin.ts";

const MAX_REQUEST = 64 * 1024;
const REQUEST_MS = 60_000;
const STOP_MS = 10_000;

const Projects = coordinationKitPlugin.selection("projects", {
  depth: "everything",
  kinds: [Project],
  sort: [],
});

type Root = Ctx<PiRoamPrincipal>;
type Request = Record<string, unknown>;

const text = (request: Request, key: string): string => {
  const value = request[key];
  if (typeof value !== "string" || value === "") {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
};

/** The live projects, wherever they are. */
async function projects(pi: WorkspaceId, ctx: Root) {
  const { list, more } = await ctx.get(SelectionList, {
    screen: coordinationKitPlugin.id("socket"),
    selection: Projects.name,
    workspace: pi,
  });
  // A list has rows only while it is followed.
  const followed = await list.watch(ctx);
  followed.start(async () => {});
  try {
    while (list.value.moreAfter) {
      await more(ctx);
    }
    return list.value.rows.map(({ name, parent, row }) => ({
      name,
      parent,
      workspace: row as WorkspaceId,
    }));
  } finally {
    await followed.stop();
  }
}

async function create(request: Request, ctx: Root) {
  const folder = text(request, "folder");
  const name = text(request, "name");
  const project = text(request, "project");
  const things = await ctx.get(Things, {});
  const pi = await things.pi({}, ctx);
  const by = { kind: "person", person: await things.owner({}, ctx) } as const;
  const workspace =
    (await projects(pi, ctx)).find((row) => row.name === project && row.parent === pi)?.workspace ??
    (
      await makeWorkspace(
        things,
        Project,
        { by, input: { folder }, name: project, workspace: pi },
        ctx,
      )
    ).workspace;
  const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
  const made = await makeWorkspace(
    things,
    SessionWorkspace,
    {
      by,
      // The user can have moved the project to another folder.
      input: { location: { kind: "folder", location: { folder, machine } } },
      name,
      workspace,
    },
    ctx,
  );
  return { session: sessionOf(made.workspace) };
}

async function list(request: Request, ctx: Root) {
  const { sessions } = request;
  if (!Array.isArray(sessions) || !sessions.every((id) => typeof id === "string")) {
    throw new Error("sessions must be an array of session IDs");
  }
  if (sessions.length === 0) {
    return { sessions: [] };
  }
  const things = await ctx.get(Things, {});
  const known = await things.archivedOf({ workspaces: sessions as WorkspaceId[] }, ctx);
  const archived = new Map<string, boolean>(known.map((row) => [row.workspace, row.archived]));
  const live = known.filter((row) => !row.archived).map((row) => row.workspace);
  const facts = new Map(
    (live.length === 0 ? [] : await things.factsOf({ rows: live }, ctx)).map((row) => [
      row.row as string,
      row.attention,
    ]),
  );
  return {
    sessions: await Promise.all(
      (sessions as WorkspaceId[]).map(async (session) => {
        if (!archived.has(session)) {
          return { name: null, session, state: "missing" };
        }
        if (archived.get(session)) {
          return { name: null, session, state: "archived" };
        }
        const info = (await ctx.get(Workspace, { workspace: session })).info.value;
        const state = facts.get(session) === "working" ? "working" : "idle";
        return { name: info.present ? info.name : null, session, state };
      }),
    ),
  };
}

async function rename(request: Request, ctx: Root) {
  const workspace = text(request, "session") as WorkspaceId;
  const held = withTicks(await ctx.get(Workspace, { workspace }), "rename");
  if (!held) {
    throw new Error(`session ${workspace} cannot be renamed`);
  }
  await held.setName({ name: text(request, "name") }, ctx);
  return {};
}

async function move(parent: WorkspaceId, workspace: WorkspaceId, archived: boolean, ctx: Root) {
  const above = withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
  if (!above) {
    throw new Error(`session ${workspace} cannot be archived or restored`);
  }
  await above.archiveWorkspace({ archived, workspace }, ctx);
  return {};
}

async function archive(request: Request, ctx: Root) {
  const session = text(request, "session") as SessionId & WorkspaceId;
  const things = await ctx.get(Things, {});
  const info = (await ctx.get(Workspace, { workspace: session })).info.value;
  if (!info.present || info.parent === null) {
    throw new Error(`session ${session} does not exist or is archived`);
  }
  const working = async () =>
    (await things.factsOf({ rows: [session] }, ctx))[0]?.attention === "working";
  if (await working()) {
    // A turn that only its worker's end cuts off would go on after a restore.
    await (await ctx.get(SessionControl, { session })).stop({}, ctx);
    for (const end = Date.now() + STOP_MS; await working();) {
      if (Date.now() > end) {
        throw new Error(`session ${session} still works after a stop`);
      }
      await sleep(100, ctx);
    }
  }
  return move(info.parent, session, true, ctx);
}

async function restore(request: Request, ctx: Root) {
  const session = text(request, "session") as WorkspaceId;
  const things = await ctx.get(Things, {});
  const pi = await things.pi({}, ctx);
  const archived = async () =>
    (await things.archivedOf({ workspaces: [session] }, ctx))[0]?.archived;
  if ((await archived()) !== true) {
    throw new Error(`session ${session} is not archived`);
  }
  // Pi Roam tells server code no archived session's place, and refuses a restore through another one.
  for (const parent of [...(await projects(pi, ctx)).map(({ workspace }) => workspace), pi]) {
    await move(parent, session, false, ctx).catch(() => undefined);
    if ((await archived()) === false) {
      return {};
    }
  }
  throw new Error(`session ${session} has no live project; restore its project in Pi Roam`);
}

const OPERATIONS = new Map<unknown, (request: Request, ctx: Root) => Promise<object>>([
  ["archive", archive],
  ["create", create],
  ["list", list],
  ["name", rename],
  ["restore", restore],
]);

/** Answer the one request of CONNECTION with ANSWER. */
function converse(connection: Socket, answer: (line: string) => Promise<object>): void {
  let input = "";
  let answered = false;
  connection.setEncoding("utf8");
  connection.setTimeout(REQUEST_MS, () => connection.destroy());
  connection.on("error", () => connection.destroy());
  connection.on("data", (chunk: string) => {
    input += chunk;
    const end = input.indexOf("\n");
    if (answered || (end < 0 && input.length <= MAX_REQUEST)) {
      return;
    }
    answered = true;
    (end < 0 ? Promise.reject(new Error("the request is too long")) : answer(input.slice(0, end)))
      .catch((error: unknown) => ({
        error: error instanceof Error ? error.message : String(error),
        ok: false,
      }))
      .then((reply) => connection.end(`${JSON.stringify(reply)}\n`))
      .catch(() => connection.destroy());
  });
}

/** Serve the socket for the Coordination Kit root ROOT, null without one, while the server is live. */
export function serveSocket(host: FacetHost<PiRoamPrincipal>, root: () => string | null): void {
  serveSelections(host, [Projects]);
  contribute(host, coordinationKitPlugin.id("socket"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx: Context) => {
      const path = join(runtime.value.dataDir, "coordination-kit.sock");
      const run = async (line: string): Promise<object> => {
        const request = JSON.parse(line) as Request;
        const operation = OPERATIONS.get(request.op);
        if (!operation) {
          throw new Error(`unknown op ${String(request.op)}`);
        }
        const result = await runtime.value.host.root((server) => operation(request, server), ctx);
        return { ok: true, root: root(), ...result };
      };
      const connections = new Set<Socket>();
      let server: Server | undefined;
      try {
        // Only one server uses the data folder, so a socket that is there belongs to an earlier run.
        await rm(path, { force: true });
        server = createServer((connection) => {
          connections.add(connection);
          connection.on("close", () => connections.delete(connection));
          converse(connection, run);
        });
        await new Promise<void>((done, fail) => {
          server!.once("error", fail);
          server!.listen(path, done);
        });
        await chmod(path, 0o600);
        await new Promise<void>((done) => {
          if (ctx.abortSignal?.aborted) {
            done();
          }
          ctx.abortSignal?.addEventListener("abort", () => done(), { once: true });
        });
      } catch (error) {
        reportError("andornaut.coordination-kit: the socket is unavailable", error, ctx);
      } finally {
        server?.close();
        for (const connection of connections) {
          connection.destroy();
        }
      }
    });
  });
}
