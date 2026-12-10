// The `Idempotency-Key` rules the server applies (validate_idempotency_key in
// crates/achilles-message/src/validation.rs): 1 to 128 characters of [A-Za-z0-9._-], never a
// `sys.` prefix. A group create (W3-32) reads the key with these rules.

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
