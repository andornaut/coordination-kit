// `harness extension`, for the harnesses whose own code connects their sessions to the wake service:
// the Pi extension and the Pi Roam plugin, which the package ships.
import { EXIT_OK, type Io } from "../../core/cli/io.ts";
import { fail, parseOptions, wellFormed } from "../args.ts";
import { SPECS } from "../spec.ts";
import { extensionPath, RELAY_HARNESSES, type RelayHarness } from "./extension.ts";

function relayHarness(value: string): RelayHarness {
  const relays: readonly string[] = RELAY_HARNESSES;
  return wellFormed(
    "HARNESS",
    value,
    (harness) => relays.includes(harness),
    RELAY_HARNESSES.join(" or "),
  ) as RelayHarness;
}

/** `harness extension HARNESS`: the absolute path of the file or folder the harness loads. */
export function harnessExtension(io: Io, _root: string, args: string[]): number {
  try {
    const { positionals } = parseOptions(SPECS["harness extension"].options, args, ["HARNESS"]);
    io.out(`${extensionPath(io, relayHarness(positionals[0]!))}\n`);
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, "harness extension");
  }
}
