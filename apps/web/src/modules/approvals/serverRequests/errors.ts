import { isApiError } from '../../../api/errors';

export function requestErrorMessage(err: unknown, fallback: string): string {
  if (!isApiError(err)) return fallback;
  switch (err.code) {
    case 'permission_denied':
      return 'You don’t have permission to perform this action.';
    case 'not_found':
      return 'This request is no longer available or you don’t have access.';
    case 'conflict':
      return 'This request changed. Review the latest version before trying again.';
    case 'unauthenticated':
      return 'Your session ended. Sign in again to continue.';
    case 'rate_limited':
      return 'The service is busy. Try again in a moment.';
    case 'unavailable':
      return 'The service is temporarily unavailable. Your draft is safe; retry to send it once.';
    case 'invalid_request': {
      const fields = err.fieldErrors.map((field) => field.message).filter(Boolean);
      return fields.length > 0 ? fields.join(' ') : (err.message || fallback);
    }
    default:
      return err.status >= 500 ? 'Something went wrong. Try again.' : (err.message || fallback);
  }
}

export function isRetryableActionError(err: unknown): boolean {
  if (!isApiError(err)) return true;
  return (
    err.status === 0 ||
    err.status >= 500 ||
    err.code === 'unavailable' ||
    err.code === 'rate_limited' ||
    err.code === 'rate_limit'
  );
}

export function isRefusedRequestError(err: unknown): boolean {
  return isApiError(err) && (err.status === 403 || err.status === 404);
}
