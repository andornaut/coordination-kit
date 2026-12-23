// Checks and text for values of unknown shape.
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
