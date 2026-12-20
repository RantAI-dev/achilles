// The `Idempotency-Key` rules the server applies (validate_idempotency_key): 1 to 128 characters
// of [A-Za-z0-9._-], never a `sys.` prefix. An absent header stays optional; a present but
// malformed one (empty, comma-joined, bad characters) is a field error, never silently ignored.

const MAX_IDEMPOTENCY_KEY_LEN = 128;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]+$/;

export const IDEMPOTENCY_KEY_MESSAGE =
  'Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters not starting with sys..';

export function isValidIdempotencyKey(raw: string): boolean {
  return (
    raw.length >= 1 &&
    raw.length <= MAX_IDEMPOTENCY_KEY_LEN &&
    IDEMPOTENCY_KEY_RE.test(raw) &&
    !raw.startsWith('sys.')
  );
}

export type OptionalIdempotencyKey =
  | { status: 'absent' }
  | { status: 'valid'; key: string }
  | { status: 'invalid' };

/** Reads the optional header: absent stays absent, present-but-malformed is `invalid`. */
export function readOptionalIdempotencyKey(headers?: HeadersInit): OptionalIdempotencyKey {
  if (headers === undefined) return { status: 'absent' };
  const raw = new Headers(headers).get('idempotency-key');
  if (raw === null) return { status: 'absent' };
  return isValidIdempotencyKey(raw) ? { status: 'valid', key: raw } : { status: 'invalid' };
}
