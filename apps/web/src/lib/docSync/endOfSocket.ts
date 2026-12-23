// What the end of a document socket means for the session.

export type EndKind =
  | 'retry'
  | 'invalid'
  | 'tooCostly'
  | 'tooLarge'
  | 'unauthenticated'
  | 'forbidden'
  | 'conflict'
  | 'refetch'
  | 'limited'
  | 'unknown';

const ERROR_KINDS: Record<string, EndKind> = {
  invalid_request: 'invalid',
  update_too_costly: 'tooCostly',
  permission_denied: 'forbidden',
  unauthenticated: 'unauthenticated',
  conflict: 'conflict',
  state_refetch: 'refetch',
  rate_limited: 'limited',
  timeout: 'retry',
};

const CLOSE_KINDS: Record<number, EndKind> = {
  1009: 'tooLarge',
  4400: 'invalid',
  4401: 'unauthenticated',
  4403: 'forbidden',
  4408: 'retry',
  4409: 'conflict',
  4413: 'tooCostly',
  4429: 'limited',
};

/** `error` is the code of the ERROR frame that came before the end, if one did. */
export function classifyEnd({ code, error }: { code: number; error: string | null }): EndKind {
  const is44xx = code >= 4400 && code < 4500;
  if (!is44xx && error !== null) {
    return Object.hasOwn(ERROR_KINDS, error) ? ERROR_KINDS[error] : 'unknown';
  }
  if (code === 4409 && error === 'state_refetch') return 'refetch';
  if (Object.hasOwn(CLOSE_KINDS, code)) return CLOSE_KINDS[code];
  return code < 4000 ? 'retry' : 'unknown';
}
