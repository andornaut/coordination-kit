// Checks and text for values of unknown shape.
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
