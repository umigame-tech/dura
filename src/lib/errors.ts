import type { ContentfulStatusCode } from "hono/utils/http-status";

export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ApiError(404, "not_found", `${what} was not found.`);
export const badRequest = (message: string, details?: Record<string, unknown>) =>
  new ApiError(400, "bad_request", message, details);
export const tooLarge = (maxBytes: number) =>
  new ApiError(413, "too_large", `The body is larger than the limit of ${maxBytes} bytes (${Math.round(maxBytes / 1024 / 1024)} MB).`);

// These match the constraint's own wording. D1 puts "SQLITE_CONSTRAINT" in the message of every constraint error
// (UNIQUE, FOREIGN KEY, NOT NULL, triggers too), so matching that would report any of them as a conflict.

/** Only UNIQUE / PRIMARY KEY violations. */
export function isUniqueViolation(err: unknown): boolean {
  return causeMatches(err, /UNIQUE constraint failed/i);
}

/** A NOT NULL violation on the given column ("table.column"), as D1 and better-sqlite3 word it. */
export function isNotNullViolation(err: unknown, column: string): boolean {
  return causeMatches(err, new RegExp(`NOT NULL constraint failed: ${column.replace(".", "\\.")}\\b`, "i"));
}

function causeMatches(err: unknown, pattern: RegExp): boolean {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    if (e instanceof Error && pattern.test(e.message)) return true;
  }
  return false;
}
