// W3-31: over plain HTTP on a non-localhost origin the browser leaves crypto.subtle undefined, so
// uploadFile must fail with the secure-context message before any request, not with a TypeError.
import { describe, expect, it } from 'bun:test';
import { uploadFile } from '../clients/blobs';
import { isSecureContextError, SECURE_CONTEXT_MESSAGE } from '../../lib/subtleCrypto';
import type { Transport, TransportRequest } from '../http';

const file = {
  name: 'notes.txt',
  type: 'text/plain',
  size: 3,
  arrayBuffer: async () => new TextEncoder().encode('abc').buffer as ArrayBuffer,
};

/** Removes crypto.subtle like an insecure browser does and returns a restore function. */
function withoutSubtle(): () => void {
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: original.getRandomValues.bind(original) },
    configurable: true,
  });
  return () => Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
}

describe('uploadFile without crypto.subtle', () => {
  it('rejects with SecureContextError naming HTTPS before any request goes out', async () => {
    const restore = withoutSubtle();
    try {
      const calls: TransportRequest[] = [];
      const t: Transport = {
        async request<T>(req: TransportRequest): Promise<T> {
          calls.push(req);
          return undefined as T;
        },
      };
      let caught: unknown;
      try {
        await uploadFile(t, async () => new Response(null, { status: 200 }), file);
      } catch (err) {
        caught = err;
      }
      expect(isSecureContextError(caught)).toBe(true);
      expect((caught as Error).message).toBe(SECURE_CONTEXT_MESSAGE);
      expect((caught as Error).message).toContain('HTTPS');
      expect(calls).toEqual([]);
    } finally {
      restore();
    }
  });
});
