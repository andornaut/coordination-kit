/**
 * A refusal: the CLI prints `{error: CODE, ...detail}` on stderr and exits 3, like a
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

/** A handoff that is not open: Coordination Kit reports it completed or cancelled. */
export class HandoffClosed extends Refusal {
  constructor(id: string, state: string) {
    super("handoff-closed", `Handoff ${id} is ${state}`, {
      handoff: id,
      state,
      reason: "only a preparing or sent handoff has target sessions to prepare",
    });
  }
}

/** An ADDRESS outside the handoff that --handoff names. */
export class AddressNotInHandoff extends Refusal {
  constructor(address: string, handoff: string) {
    super("address-not-in-handoff", `${address} is not in handoff ${handoff}`, {
      address,
      handoff,
    });
  }
}

/** An ADDRESS that names no registered app or role. */
export class UnknownAddress extends Refusal {
  constructor(address: string) {
    super("unknown-address", `Unknown ADDRESS ${address}`, { address });
  }
}
