// Runs before each file of unit tests, so that none reads the user's own configuration.
import { scratchDirectory } from "./testFixtures.ts";

process.env.XDG_CONFIG_HOME = scratchDirectory("user-config-");
