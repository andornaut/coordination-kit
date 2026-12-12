// Scoped selection is a revision-checked registry mutation, separate from provider activation.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { dumpsJson } from "../../core/encoding/pyjson.ts";
import { publicRoleName, resolvePublicRole } from "../../registry/resolve.ts";
import { type HarnessSelection, selectHarness } from "../../registry/selection.ts";
import { readRegistry } from "../../registry/store.ts";
import { errorMessage, parseOptions, systemClock } from "../args.ts";
import { commandUsage, SPECS } from "../spec.ts";
import { selectedGeneration } from "../store/selected.ts";

export const harnessSelect: Handler = (io, root, args) => {
  let values;
  try {
    ({ values } = parseOptions(SPECS["harness select"].options, args));
  } catch (error) {
    const message = errorMessage(error);
    io.err(`coordination-kit: ${message}\n${commandUsage("harness select")}\n`);
    return EXIT_USAGE;
  }
  const { app, "expected-revision": revision, harness, role } = values;
  if (
    (harness !== "claude" && harness !== "codex" && harness !== "default") ||
    typeof revision !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(revision) ||
    !Number.isSafeInteger(Number(revision)) ||
    (app === undefined && role === undefined)
  ) {
    io.err(`${commandUsage("harness select")}\n`);
    return EXIT_USAGE;
  }
  try {
    const generation = selectedGeneration(io);
    const layout = generation?.layout ?? loadLayout(root);
    const current = generation?.readRegistry() ?? readRegistry(layout);
    const scope: HarnessSelection = {
      ...(app === undefined ? {} : { apps: app }),
      harness,
      ...(role === undefined
        ? {}
        : { roles: generation ? role : role.map((name) => resolvePublicRole(current, name)) }),
    };
    const registry = generation
      ? generation.selectHarness(Number(revision), scope)
      : selectHarness(systemClock, layout, Number(revision), scope);
    if (generation || Object.values(registry.roles).some((entry) => entry.publicName)) {
      const publicName =
        generation?.identity.publicName ?? ((key: string) => publicRoleName(registry, key));
      const output = {
        ...registry,
        operations: Object.fromEntries(
          Object.entries(registry.operations).map(([app, operation]) => [
            app,
            { ...operation, busOwner: publicName(operation.busOwner) },
          ]),
        ),
        roles: Object.fromEntries(
          Object.entries(registry.roles).map(([role, value]) => [publicName(role), value]),
        ),
        transfers: registry.transfers.map((t) => ({ ...t, roles: t.roles.map(publicName) })),
      };
      io.out(`${dumpsJson(output)}\n`);
      return EXIT_OK;
    }
    io.out(`${dumpsJson(registry)}\n`);
    return EXIT_OK;
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
};
