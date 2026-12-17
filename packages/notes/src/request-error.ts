/** Playwright appends a call log containing request headers to some failures. */
export function safeErrorMessage(error: unknown, fallback?: string): string {
  const message = error instanceof Error ? error.message : fallback ?? String(error);
  const log = message.search(/(?:^|\r?\n|\r)[ \t]*Call log:/i);
  const summary = log === -1 ? message : message.slice(0, log);
  return summary.replace(
    /\b(set-cookie|cookie|proxy-authorization|authorization)([ \t]*:[ \t]*)[^\r\n]*/gi,
    '$1$2[REDACTED]'
  );
}

/** Rebuild the error so its original stack, cause and request metadata cannot escape. */
export function toSafeRequestError(error: unknown): Error {
  const safe = new Error(safeErrorMessage(error));
  if (error instanceof Error) safe.name = safeErrorMessage(error.name);
  return safe;
}
