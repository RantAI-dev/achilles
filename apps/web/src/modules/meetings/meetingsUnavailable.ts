import { isApiError } from '../../api/errors';

export const MEETINGS_UNAVAILABLE_TOAST =
  'Event saved without an Achilles Meeting: meetings are not available on this server right now.';

/**
 * A 503 `unavailable` only means meetings are absent on this server when it is not a busy answer:
 * a save that waited too long for a database lock comes back with a short Retry-After, and the same
 * action works a moment later.
 */
export function isMeetingsUnavailable(err: unknown): boolean {
  if (!isApiError(err) || err.status !== 503 || err.code !== 'unavailable') return false;
  return err.retryAfterSeconds === null || err.retryAfterSeconds >= 60;
}
