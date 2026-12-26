/** A refusal of this layer, which `fail` in src/commands/args.ts reports with exit 3. */
export class Refusal extends Error {
  readonly code: string;
  readonly detail: Record<string, string>;

  constructor(code: string, message: string, detail: Record<string, string> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}
