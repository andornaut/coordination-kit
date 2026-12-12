// Doctor reports capabilities without sending, activating or changing registry state.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../../core/cli/io.ts";
import { loadLayout, roleKeys } from "../../core/configuration/layout.ts";
import { publicRoleName, resolvePublicRole } from "../../registry/resolve.ts";
import { readRegistry } from "../../registry/store.ts";
import { diagnoseHarness } from "../../review/diagnostics.ts";
import { parseOptions, usageHint } from "../args.ts";

export const DOCTOR_OPTIONS = {
  app: { multiple: true, type: "string" },
  role: { multiple: true, type: "string" },
} as const;

const USAGE =
  "coordination-kit harness doctor --app ID ... [--role ROLE ...]\n" +
  "coordination-kit harness doctor --role ROLE ...\n" +
  "coordination-kit harness doctor";

function invalidScope(
  io: Io,
  hint = "Hint: Choose one selector form above and supply nonblank IDs or roles.\n",
): number {
  io.err(`coordination-kit: invalid_doctor_scope\n${USAGE}\n${hint}`);
  return EXIT_USAGE;
}

export const harnessDoctor: Handler = async (io, root, args) => {
  let values;
  try {
    ({ values } = parseOptions(DOCTOR_OPTIONS, args));
  } catch (error) {
    return invalidScope(io, usageHint("harness doctor", DOCTOR_OPTIONS, error));
  }
  if ([...(values.app ?? []), ...(values.role ?? [])].some((value) => value.trim() === "")) {
    return invalidScope(io);
  }
  try {
    const layout = loadLayout(root);
    const registry = readRegistry(layout);
    let roles = values.role?.map((name) => resolvePublicRole(registry, name));
    if (values.app === undefined && values.role === undefined) {
      roles = roleKeys(layout.config);
      if (roles.length !== 1) {
        return invalidScope(io);
      }
    }
    const report = await diagnoseHarness(io.env, layout, registry, {
      ...(values.app === undefined ? {} : { apps: values.app }),
      ...(roles === undefined ? {} : { roles }),
    });
    io.out(
      `${JSON.stringify({
        ...report,
        roles: report.roles.map((row) => ({ ...row, role: publicRoleName(registry, row.role) })),
      })}\n`,
    );
    return report.roles.some((row) => row.failed_layer !== null) ? EXIT_INVALID : EXIT_OK;
  } catch {
    io.err(
      "coordination-kit: doctor_configuration_unavailable\n" +
        "Hint: Check the workspace configuration and registry, then use a configured app or role.\n",
    );
    return EXIT_INVALID;
  }
};
