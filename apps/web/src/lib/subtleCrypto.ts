// Web Crypto needs a secure context: over plain HTTP on a non-localhost origin the browser leaves
// `crypto.subtle` undefined, so a direct call dies with an uncaught TypeError. Read
// `globalThis.crypto` at call time, not at module load, so tests can remove it.
export const SECURE_CONTEXT_MESSAGE =
  'This needs a secure connection. Open Achilles over HTTPS (or on localhost) to upload files and join meetings.';

export class SecureContextError extends Error {
  constructor() {
    super(SECURE_CONTEXT_MESSAGE);
    this.name = 'SecureContextError';
  }
}

export function isSecureContextError(value: unknown): value is SecureContextError {
  return value instanceof SecureContextError;
}

export function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new SecureContextError();
  return subtle;
}
