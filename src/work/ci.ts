// The CI wait of `work merge` and `work verify`: read every CI run the forge reports on a commit
// until none is still running or the wait ends. A commit without runs passes once the forge has had
// time to register them, as in Delivery Kit's CI watch. An app whose remote names no supported
// forge has no CI to wait for.
import { type ForgeCi, ForgeError } from "../adapters/forge/index.ts";

/** How long merge and verify wait for CI by default: Delivery Kit's CI watch timeout. */
export const CI_TIMEOUT_SECONDS = 1800;
/** The longest wait `--ci-timeout` accepts. */
export const CI_TIMEOUT_MAX_SECONDS = 86_400;
/** How often a wait reads the forge again. */
export const CI_POLL_SECONDS = 30;
/** How long a commit without CI runs stays pending: Delivery Kit's CI watch settle time. */
export const CI_NO_RUNS_SETTLE_SECONDS = 120;

/** The clock a CI wait reads and sleeps on; tests replace it. */
export interface CiClock {
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

export const SYSTEM_CI_CLOCK: CiClock = {
  now: () => Date.now(),
  sleep: (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    }),
};

/**
 * Read the CI runs with `read` until none is pending, then return that reading. A reading without
 * runs is pending until `CI_NO_RUNS_SETTLE_SECONDS` have passed since the wait started. A reading at
 * the end of `timeoutSeconds` that is still pending is returned as is. A timeout of 0 reads once,
 * and a commit without runs then passes. A failed forge request is read again until the wait ends,
 * then thrown.
 */
export async function waitForCi(
  clock: CiClock,
  timeoutSeconds: number,
  read: () => ForgeCi,
): Promise<ForgeCi> {
  const start = clock.now();
  const deadline = start + timeoutSeconds * 1000;
  for (;;) {
    let reading: ForgeCi | undefined;
    let failure: unknown;
    try {
      reading = read();
      if (
        reading.runs.length === 0 &&
        timeoutSeconds > 0 &&
        clock.now() - start < CI_NO_RUNS_SETTLE_SECONDS * 1000
      ) {
        reading = { ...reading, state: "pending" };
      }
    } catch (error) {
      if (!(error instanceof ForgeError && error.code === "forge-request-failed")) {
        throw error;
      }
      failure = error;
    }
    if (reading?.state === "passed" || reading?.state === "failed") {
      return reading;
    }
    if (clock.now() + CI_POLL_SECONDS * 1000 > deadline) {
      if (reading === undefined) {
        throw failure;
      }
      return reading;
    }
    // Each reading waits for the previous one: the forge is polled, not read in parallel.
    // eslint-disable-next-line no-await-in-loop
    await clock.sleep(CI_POLL_SECONDS * 1000);
  }
}
