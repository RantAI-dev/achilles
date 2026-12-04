import { isApiError } from '../../api/errors';

/**
 * Formats a failed mutation error per Decision 17: field error messages when present, else the
 * envelope message.
 */
export function formatMutationError(err: unknown): string {
  if (isApiError(err)) {
    if (err.fieldErrors.length > 0) {
      return err.fieldErrors.map((f) => f.message).join(' ');
    }
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Something went wrong. Try again.';
}
