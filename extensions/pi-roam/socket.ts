// The private socket for Coordination Kit: it creates, lists, names, moves, archives and restores the
// sessions of this server. The socket lies in the server's data folder, which only its user can
// open. A connection sends one JSON line and gets one back: {"ok":true,...} or
// {"ok":false,"error"}, each with the "version" of the plugin, that of its release, and the "protocol"
// of protocol.ts, which numbers these operations.
//
//   {"op":"create","project","folder","name"}   {"session"}: a session in FOLDER, in the project
//                                               PROJECT, with the optional "model", MODEL or
//                                               PROVIDER/MODEL, else the default model of the
//                                               project or the server; refused without one. The
//                                               optional "thinking" is the level, else that of the
//                                               default model, else medium. A new
//                                               project lies in the optional absolute
//                                               "projectFolder", else in FOLDER
//   {"op":"defaults","project","folder"}        sets the optional "model" and "thinking" in the
//                                               Session defaults of the project PROJECT, whose folder
//                                               is in the workspace of FOLDER
//   {"op":"project","project","folder","from"}  {"found"}: gives the project whose folder is FROM the
//                                               folder FOLDER and the name PROJECT, after a move of a
//                                               workspace, or with FROM as FOLDER after a rename. "found"
//                                               is whether a project has them now; refused when several
//                                               have the folder FROM
//   {"op":"list","sessions":[ID...]}            {"sessions":[{"session","name","state","asks"}]}, the
//                                               state idle, working, archived or missing. "asks" is
//                                               whether a live one waits for the owner of the server to
//                                               answer a request of its tools, which an archive closes
//   {"op":"name","session","name"}
//   {"op":"move","session","folder"}            the session works in FOLDER from its next turn, unless
//                                               its folder exists in the same workspace already; refused
//                                               when it is in another one that has the session
//   {"op":"archive","session","ifIdle"}         {"archived","interrupted"}: it stops the turn first, and
//                                               "interrupted" is whether one ran. With IFIDLE a session
//                                               that works stays as it is, and "archived" is false. Kits
//                                               before 0.56.0 send no IFIDLE
//   {"op":"restore","session"}
//   {"op":"review","prompt","schema"}           {"report"}: one call of a model, whose answer has the form
//                                               of the JSON schema SCHEMA, in a session of its own that
//                                               is then removed. "model" and "thinking" as in "create",
//                                               with the default of the server. The end of the
//                                               connection cancels it
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { chmod, lstat, rename as renameFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

import {
  type Context,
  contribute,
  reportError,
  type RequestId,
  RequestInbox,
  SelectionList,
  type SessionId,
  sessionOf,
  sleep,
  type ThingId,
  until,
  untilAborted,
  withAbortSignal,
  withTicks,
  Workspace,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, OneThing, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

import { findProject, moveProject, setDefaults } from "./defaults.ts";
import manifest from "./plugin.json" with { type: "json" };
import { coordinationKitPlugin } from "./plugin.ts";
import { PLUGIN_PROTOCOL } from "./protocol.ts";
import { isReview, removeReview, review } from "./review.ts";
import { hasSession, workspaceRoot } from "./root.ts";

/** A review sends the whole diff. */
const MAX_REQUEST = 4 * 1024 * 1024;
const REQUEST_MS = 60_000;
const STOP_MS = 10_000;

/** The thing of each session that holds its folder. Its parent is the session. */
export const Agents = coordinationKitPlugin.selection("agents", {
  depth: "everything",
  kinds: [AgentKind],
  sort: [],
});

export const Projects = coordinationKitPlugin.selection("projects", {
  depth: "everything",
  kinds: [Project],
  sort: [],
});

export const Sessions = coordinationKitPlugin.selection("sessions", {
  depth: "everything",
  kinds: [SessionWorkspace],
  sort: [],
});

type Root = Parameters<typeof nearestDefaults>[1];
type Request = Record<string, unknown>;

const text = (request: Request, key: string): string => {
  const value = request[key];
  if (typeof value !== "string" || value === "") {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
};

/** The rows of the registered selection NAME that are not archived, wherever they are. */
export async function liveRows({ name }: { readonly name: string }, ctx: Root) {
  const things = await ctx.get(Things, {});
  const { list, more } = await ctx.get(SelectionList, {
    screen: coordinationKitPlugin.id("socket"),
    selection: name,
    workspace: await things.pi({}, ctx),
  });
  // A list has rows only while it is followed.
  const followed = await list.watch(ctx);
  followed.start(async () => {});
  try {
    while (list.value.moreAfter) {
      await more(ctx);
    }
    return [...list.value.rows];
  } finally {
    await followed.stop();
  }
}

/**
 * The model that NAMED, `MODEL` or `PROVIDER/MODEL`, names among those that new sessions in
 * WORKSPACE are offered. The provider is its name on the server's page, in any case, or its ID.
 */
async function offeredModel(
  named: string,
  workspace: WorkspaceId,
  ctx: Root,
): Promise<Pick<ModelChoice, "model" | "provider">> {
  const offered = withTicks(await ctx.get(SessionModels, { agents: "new", workspace }), "worker");
  if (!offered) {
    throw new Error("the server does not list its models");
  }
  await until(offered.complete, (complete) => complete, ctx);
  const matches = (await offered.list({}, ctx)).flatMap(
    ({ models, name, provider, providerName }) =>
      models
        .filter(
          ({ model }) =>
            model === named ||
            [name, provider, providerName].some(
              (each) =>
                named.endsWith(`/${model}`) &&
                named.slice(0, -model.length - 1).toLowerCase() === each.toLowerCase(),
            ),
        )
        .map(({ model }) => ({ choice: { model, provider }, label: `${name}/${model}` })),
  );
  const [match, other] = matches;
  if (!match) {
    throw new Error(`no provider of the server offers the model ${named}`);
  }
  if (other) {
    const labels = matches.map(({ label }) => label).join(", ");
    throw new Error(`several providers offer the model ${named}: ${labels}`);
  }
  return match.choice;
}

/** The model and the level that REQUEST names, for what it leaves out those of PRESET, in WORKSPACE. */
async function modelChoice(
  request: Request,
  preset: ModelChoice | null | undefined,
  workspace: WorkspaceId,
  ctx: Root,
): Promise<ModelChoice> {
  const model =
    request.model === undefined
      ? preset
      : {
          ...(await offeredModel(text(request, "model"), workspace, ctx)),
          thinking: preset?.thinking ?? ("medium" as const),
        };
  if (!model) {
    throw new Error(
      "the server has no default model: choose one in its Session defaults, after you sign in to a " +
        "provider or install the plugin of a local one",
    );
  }
  return request.thinking === undefined
    ? model
    : { ...model, thinking: text(request, "thinking") as ModelChoice["thinking"] };
}

/** The live projects, wherever they are. */
const projects = async (ctx: Root) =>
  (await liveRows(Projects, ctx)).map(({ name, parent, row }) => ({
    name,
    parent,
    workspace: row as WorkspaceId,
  }));

async function create(request: Request, ctx: Root) {
  const folder = text(request, "folder");
  const name = text(request, "name");
  const project = text(request, "project");
  // The folder of a project that this request makes; an existing project keeps its own.
  const projectFolder =
    request.projectFolder === undefined ? folder : text(request, "projectFolder");
  if (request.projectFolder !== undefined && !isAbsolute(projectFolder)) {
    throw new Error("projectFolder must be an absolute path");
  }
  const things = await ctx.get(Things, {});
  const pi = await things.pi({}, ctx);
  const by = { kind: "person", person: await things.owner({}, ctx) } as const;
  const found = await findProject(
    await projects(ctx),
    { folder: projectFolder, name: project, pi },
    ctx,
  );
  // A project keeps the default model of the time when it was made, which can be none. A session
  // without a model takes its inputs and never answers.
  const preset = found?.model ?? (await nearestDefaults(pi, ctx)).model;
  const choice = await modelChoice(request, preset, found?.workspace ?? pi, ctx);
  const workspace =
    found?.workspace ??
    (
      await makeWorkspace(
        things,
        Project,
        { by, input: { folder: projectFolder }, name: project, workspace: pi },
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
      input: { location: { kind: "folder", location: { folder, machine } }, model: choice },
      name,
      workspace,
    },
    ctx,
  );
  return { session: sessionOf(made.workspace) };
}

async function defaults(request: Request, ctx: Root) {
  const folder = text(request, "folder");
  const project = text(request, "project");
  const pi = await (await ctx.get(Things, {})).pi({}, ctx);
  const found = await findProject(await projects(ctx), { folder, name: project, pi }, ctx);
  if (!found) {
    throw new Error(`the server has no project ${project} for this workspace`);
  }
  const change = {
    ...(request.model === undefined
      ? {}
      : { model: await offeredModel(text(request, "model"), found.workspace, ctx) }),
    ...(request.thinking === undefined
      ? {}
      : { thinking: text(request, "thinking") as ModelChoice["thinking"] }),
  };
  await setDefaults(found.workspace, folder, change, ctx);
  return {};
}

async function project(request: Request, ctx: Root) {
  const wanted = {
    folder: text(request, "folder"),
    from: text(request, "from"),
    name: text(request, "project"),
  };
  return { found: await moveProject(await projects(ctx), wanted, ctx) };
}

/**
 * The sessions whose requests wait in the Inbox of the server's owner. Only people have one. The socket is the
 * owner's too, because only their system user reaches it.
 */
async function askingSessions(ctx: Root, host: ServerRuntime["host"]): Promise<Set<string>> {
  const things = await ctx.get(Things, {});
  const owner = { kind: "person", name: "", person: await things.owner({}, ctx) } as const;
  return host.root(
    async (root) => {
      const inbox = await root.get(RequestInbox, {});
      const asking = new Set<string>();
      let after: { after?: RequestId } = {};
      for (;;) {
        const { next, rows } = await inbox.actionablePage({ ...after, limit: 100 }, root);
        rows.forEach(({ conversation }) => conversation && asking.add(conversation.session));
        if (next === undefined) {
          return asking;
        }
        after = { after: next };
      }
    },
    ctx,
    { principal: owner },
  );
}

async function list(request: Request, ctx: Root, host: ServerRuntime["host"]) {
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
  const asking = live.length === 0 ? new Set() : await askingSessions(ctx, host);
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
        return {
          asks: asking.has(session),
          name: info.present ? info.name : null,
          session,
          state,
        };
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

/** The relay finds a session's workspace from its folder, and a hand-made one can have a scratch folder. */
async function move(request: Request, ctx: Root) {
  const session = text(request, "session");
  const folder = text(request, "folder");
  const row = (await liveRows(Agents, ctx)).find(({ parent }) => parent === session);
  if (!row) {
    throw new Error(`session ${session} does not exist or is archived`);
  }
  const agent = await ctx.get(AgentKind.contract, {
    thing: row.row as ThingId,
    workspace: row.parent as WorkspaceId,
  } as never);
  const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
  const now = agent.location.value;
  if (now !== null && now.machine !== machine) {
    throw new Error(`session ${session} works on another machine`);
  }
  const root = now === null ? null : workspaceRoot(now.folder);
  const destination = workspaceRoot(folder);
  if (now !== null && root !== null && root === destination) {
    // A project can have moved within the workspace.
    if (existsSync(now.folder)) {
      return {};
    }
  } else if (root !== null && hasSession(root, [session])) {
    throw new Error(`session ${session} is registered in the workspace ${root}`);
  }
  const held = withTicks(agent, "configure");
  if (!held) {
    throw new Error(`session ${session} cannot be moved`);
  }
  const conversation = agent.main.value;
  await held.moveLocation(
    { location: { folder, machine }, ...(conversation === null ? {} : { conversation }) },
    ctx,
  );
  return {};
}

/** The workspace PARENT of the session WORKSPACE, in which that can be archived and restored. */
async function above(parent: WorkspaceId, workspace: WorkspaceId, ctx: Root) {
  const held = withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
  if (!held) {
    throw new Error(`session ${workspace} cannot be archived or restored`);
  }
  return held;
}

async function archive(request: Request, ctx: Root) {
  const session = text(request, "session") as SessionId & WorkspaceId;
  const things = await ctx.get(Things, {});
  const info = (await ctx.get(Workspace, { workspace: session })).info.value;
  if (!info.present || info.parent === null) {
    throw new Error(`session ${session} does not exist or is archived`);
  }
  const parent = await above(info.parent, session, ctx);
  const working = async () =>
    (await things.factsOf({ rows: [session] }, ctx))[0]?.attention === "working";
  // Nothing but the archive follows this for an idle session, so that hardly a turn can begin in between.
  const interrupted = await working();
  if (interrupted && request.ifIdle === true) {
    return { archived: false };
  }
  if (interrupted) {
    // A turn that only its worker's end cuts off would go on after a restore.
    let failed: Error | undefined;
    // A worker that hangs answers neither.
    ctx
      .get(SessionControl, { session })
      .then((control) => control.stop({}, ctx))
      .catch((error: Error) => {
        failed = error;
      });
    for (const end = Date.now() + STOP_MS; await working();) {
      if (failed) {
        throw failed;
      }
      if (Date.now() > end) {
        throw new Error(
          `session ${session} still works ${STOP_MS / 1000} seconds after a stop; its worker may hang`,
        );
      }
      await sleep(100, ctx);
    }
  }
  await parent.archiveWorkspace({ archived: true, workspace: session }, ctx);
  return { archived: true, interrupted };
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
  // Pi Roam tells server code no archived session's place, and refuses a restore through another
  // one.
  for (const parent of [...(await projects(ctx)).map(({ workspace }) => workspace), pi]) {
    await above(parent, session, ctx)
      .then((held) => held.archiveWorkspace({ archived: false, workspace: session }, ctx))
      .catch(() => undefined);
    if ((await archived()) === false) {
      return {};
    }
  }
  throw new Error(`session ${session} has no live project; restore its project in Pi Roam`);
}

const OPERATIONS = new Map<
  unknown,
  (request: Request, ctx: Root, host: ServerRuntime["host"]) => Promise<object>
>([
  ["archive", archive],
  ["create", create],
  ["defaults", defaults],
  ["list", list],
  ["move", move],
  ["name", rename],
  ["project", project],
  ["restore", restore],
]);

/** Answer the one request of CONNECTION with ANSWER, whose signal is its end. */
export function converse(
  connection: Socket,
  answer: (line: string, signal: AbortSignal) => Promise<object>,
): void {
  let input = "";
  let answered = false;
  const closed = new AbortController();
  connection.on("close", () => closed.abort());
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
    // One request per connection: what follows its line is dropped. It is still read, which shows the
    // client's end. The client decides how long it waits.
    connection.removeAllListeners("data");
    connection.resume();
    connection.setTimeout(0);
    (end < 0 || end > MAX_REQUEST
      ? Promise.reject(new Error("the request is too long"))
      : answer(input.slice(0, end), closed.signal)
    )
      .catch((error: unknown) => ({
        error: error instanceof Error ? error.message : String(error),
        ok: false,
      }))
      .then((reply) =>
        connection.end(
          `${JSON.stringify({ protocol: PLUGIN_PROTOCOL, version: manifest.version, ...reply })}\n`,
        ),
      )
      .catch(() => connection.destroy());
  });
}

/** Serve the socket, for every workspace, while the server is live. */
export function serveSocket(host: Parameters<typeof contribute>[0]): void {
  contribute(host, coordinationKitPlugin.id("socket"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx: Context) => {
      const path = join(runtime.value.dataDir, "coordination-kit.sock");
      // One `create` at a time, so two for a new project make it once.
      let creating: Promise<unknown> = Promise.resolve();
      const { host: roam } = runtime.value;
      const report = async (request: Request, context: Context) => {
        const { schema } = request;
        if (typeof schema !== "object" || schema === null) {
          throw new Error("schema must be an object");
        }
        const prompt = text(request, "prompt");
        const choice = await roam.root(async (root) => {
          const pi = await (await root.get(Things, {})).pi({}, root);
          return modelChoice(request, (await nearestDefaults(pi, root)).model, pi, root);
        }, context);
        return { ok: true, report: await review(choice, prompt, schema, roam, context) };
      };
      const run = async (line: string, signal: AbortSignal): Promise<object> => {
        const request = JSON.parse(line) as Request;
        if (request.op === "review") {
          return report(request, withAbortSignal(signal, ctx));
        }
        const operation = OPERATIONS.get(request.op);
        if (!operation) {
          throw new Error(`unknown op ${String(request.op)}`);
        }
        const answer = () => roam.root((server) => operation(request, server, roam), ctx);
        let result: object;
        if (request.op === "create") {
          const turn = creating.then(answer, answer);
          creating = turn.catch(() => undefined);
          result = await turn;
        } else {
          result = await answer();
        }
        return { ok: true, ...result };
      };
      // The reviews that the last end of the server cut off.
      await roam
        .root(async (root) => {
          const rows = await liveRows(Sessions, root);
          return rows.filter(({ name }) => isReview(name)).map(({ row }) => row as WorkspaceId);
        }, ctx)
        .then((left) => Promise.all(left.map((session) => removeReview(session, roam))))
        .catch((error: unknown) =>
          reportError("andornaut.coordination-kit: old reviews cannot be removed", error, ctx),
        );
      const connections = new Set<Socket>();
      const server = createServer((connection) => {
        connections.add(connection);
        connection.on("close", () => connections.delete(connection));
        converse(connection, run);
      });
      // A reload's new socket can be in place before this one closes, so only this socket's own
      // file, the same inode, is removed.
      let own: { readonly dev: number; readonly ino: number } | undefined;
      try {
        // Listen on a temporary name and move it into place, so the path always has a socket. The name is
        // the shorter one, because the system limits the length of the path that a server listens on.
        const temporary = join(dirname(path), `.ck-${randomBytes(6).toString("hex")}`);
        await new Promise<void>((done, fail) => {
          server.once("error", fail);
          server.listen(temporary, done);
        });
        await chmod(temporary, 0o600);
        own = await lstat(temporary);
        await renameFile(temporary, path);
        await untilAborted(ctx);
      } finally {
        server.close();
        for (const connection of connections) {
          connection.destroy();
        }
        try {
          const now = lstatSync(path);
          if (own !== undefined && now.ino === own.ino && now.dev === own.dev) {
            unlinkSync(path);
          }
        } catch {
          // Gone already.
        }
      }
    });
  });
}
