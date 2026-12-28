// A read-only command outside a workspace: the report of each known workspace.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../core/cli/io.ts";
import { refuseForeignRoot } from "../core/cli/root.ts";
import { fail } from "./args.ts";

/**
 * Run `handler` in each of `roots` and print its reports under a heading for each workspace, or for
 * `--format json` as `{schema, workspaces}`. A workspace without a report is `{schema, error, reason,
 * workspace}` there. Exits 1 when a workspace gives no report, or one with problems.
 */
export async function everyWorkspace(
  io: Io,
  roots: readonly string[],
  handler: Handler,
  args: readonly string[],
): Promise<number> {
  const runs = await Promise.all(
    roots.map(async (root) => {
      const run = { err: "", out: "", root };
      const own: Io = {
        ...io,
        err: (text) => {
          run.err += text;
        },
        failed: (failure) => {
          run.out =
            io.format === "json"
              ? `${JSON.stringify({ schema: 1, ...failure, workspace: root })}\n`
              : `Not read: ${failure.reason} (${failure.error})\n`;
        },
        out: (text) => {
          run.out += text;
        },
        workspace: root,
      };
      try {
        // A report can run the Delivery Kit installed there.
        refuseForeignRoot(root);
      } catch (error) {
        const code = fail(own, error);
        return { ...run, code };
      }
      const code = await handler(own, root, [...args]);
      return { ...run, code };
    }),
  );
  // Bad arguments are the same in every workspace.
  const misused = runs.find(({ code }) => code === EXIT_USAGE);
  if (misused !== undefined) {
    io.err(misused.err);
    return EXIT_USAGE;
  }
  io.out(
    io.format === "json"
      ? `${JSON.stringify({ schema: 1, workspaces: runs.map(({ out }) => JSON.parse(out) as unknown) })}\n`
      : runs.map(({ out, root }) => `Workspace ${root}\n${out}`).join("\n"),
  );
  const err = runs.map((run) => run.err).join("");
  if (err !== "") {
    io.err(err);
  }
  return runs.every(({ code }) => code === EXIT_OK) ? EXIT_OK : EXIT_INVALID;
}
