import type { ApiError } from '../api/errors';

export function formatRateLimitMessage(retryAfterSeconds: number | null): string {
  return retryAfterSeconds !== null
    ? `Too many attempts. Try again in ${retryAfterSeconds} seconds.`
    : 'Too many attempts. Try again later.';
}

/**
 * Extracts the first server message for each JSON pointer in `allowedFields`.
 */
export function mapFieldErrors<F extends string>(
  err: ApiError,
  allowedFields: readonly F[]
): Partial<Record<F, string>> {
  const allowed = new Set<string>(allowedFields);
  const mapped: Partial<Record<F, string>> = {};
  for (const fieldError of err.fieldErrors) {
    if (allowed.has(fieldError.field) && !(fieldError.field in mapped)) {
      mapped[fieldError.field as F] = fieldError.message;
    }
  }
  return mapped;
}
