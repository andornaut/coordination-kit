// Durations on the command line: a whole number with a unit, `ms`, `s`, `m` or `h`, such as `30s`,
// `15m` or `2h`, or `0`. Every option that takes a length of time uses this form.

const UNIT_MILLISECONDS: Readonly<Record<string, number>> = {
  h: 3_600_000,
  m: 60_000,
  ms: 1,
  s: 1000,
};

/** The milliseconds `text` names, or null when it is not a duration. */
export function parseDuration(text: string): number | null {
  if (text === "0") {
    return 0;
  }
  const match = /^([1-9]\d{0,8})(ms|s|m|h)$/u.exec(text);
  return match === null ? null : Number(match[1]) * UNIT_MILLISECONDS[match[2]!]!;
}
