/**
 * A refusal: the CLI prints `{schema: 1, error: CODE, ...detail}` on stderr and exits 3, like a
 * Delivery Kit or Coordination Kit refusal.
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

/** An ADDRESS that names no registered app or role. */
export class UnknownAddress extends Refusal {
  constructor(address: string) {
    super("unknown-address", `Unknown ADDRESS ${address}`, { address });
  }
}
