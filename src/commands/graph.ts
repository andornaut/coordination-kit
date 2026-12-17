// Decision graph queries over the configured apps' work files and the store: `graph show [WORK]`
// and `graph why DECISION`. Each prints one JSON object; a refusal prints one `{"error":CODE}` line
// on stderr and exits 3, a transient failure exits 1 and a usage error exits 2.
import type { Handler } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import { Store } from "../store/db.ts";
import { listApps } from "../work/apps.ts";
import {
  buildGraph,
  findDecision,
  findWork,
  type Graph,
  graphJson,
  neighbourhood,
  why,
} from "../work/graph.ts";
import { Usage, verbFamily } from "./args.ts";

export const GRAPH_SHOW_OPTIONS = { depth: { type: "string" } } as const;
export const GRAPH_WHY_OPTIONS = {} as const;

/** The graph verbs' wrapper: Git over the real environment and the root's apps. */
const graphVerb = verbFamily("graph", (io, root) => ({
  env: io.env,
  git: systemGit(io.env),
  root,
}));

function load(context: { readonly env: NodeJS.ProcessEnv; readonly root: string }): Graph {
  const git = systemGit(context.env);
  const layout = loadLayout(context.root);
  const store = Store.readLayout(context, layout);
  try {
    return buildGraph(git, listApps(git, layout), store);
  } finally {
    store?.close();
  }
}

/** `graph show [WORK]`: the whole graph, or the nodes within `--depth` (default 2) of WORK. */
export const graphShow: Handler = graphVerb(
  "graph show",
  GRAPH_SHOW_OPTIONS,
  (context, values, [work]) => {
    const depthText = values.depth as string | undefined;
    if (
      depthText !== undefined &&
      (work === undefined || !/^(?:[0-9]|[1-9][0-9])$/.test(depthText))
    ) {
      throw new Usage("--depth takes 0 to 99 and needs WORK");
    }
    const current = load(context);
    const selected =
      work === undefined
        ? current
        : neighbourhood(current, findWork(current, work), Number(depthText ?? 2));
    return {
      kind: "graph",
      schema: 2,
      unavailable: current.unavailable,
      ...graphJson(selected),
    };
  },
  "optional",
);

export const graphWhy: Handler = graphVerb(
  "graph why",
  GRAPH_WHY_OPTIONS,
  (context, _values, [decision]) => {
    const current = load(context);
    return {
      kind: "graph-why",
      schema: 2,
      unavailable: current.unavailable,
      ...why(current, findDecision(current, decision!)),
    };
  },
  1,
);
