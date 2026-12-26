/**
 * A refusal: the CLI prints `REASON (CODE)` on stderr, or `{error: CODE, reason, ...detail}` with
 * --format json, and exits 3, like a Delivery Kit or Coordination Kit refusal.
 */
export class Refusal extends Error {
  readonly code: string;
  readonly detail: Record<string, string>;

  constructor(code: string, message: string, detail: Record<string, string> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}
