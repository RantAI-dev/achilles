// W3-31: the demo complete handler hashes the staged bytes with Web Crypto. Without
// crypto.subtle it must reject with the secure-context message, not a TypeError.
import { describe, expect, it } from 'bun:test';
import { isSecureContextError, SECURE_CONTEXT_MESSAGE } from '../../lib/subtleCrypto';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return line!.split(';')[0];
}

/** Removes crypto.subtle like an insecure browser does and returns a restore function. */
function withoutSubtle(): () => void {
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: original.getRandomValues.bind(original) },
    configurable: true,
  });
  return () => Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
}

describe('demo blob complete without crypto.subtle', () => {
  it('rejects with the HTTPS secure-context message after the bytes are staged', async () => {
    const restore = withoutSubtle();
    try {
      const store = new DemoStore();
      const fetch = createDemoFetchWithStore(store, { browserSession: false });
      const cookie = await login(fetch, ALEX.email);

      // Create and stage are plain byte shuffling: they work without Web Crypto.
      const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
      const created = await fetch('/v1/blobs', {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'a.txt', contentType: 'text/plain', sizeBytes: 3, sha256 }),
      });
      expect(created.status).toBe(201);
      const { blob, upload } = (await created.json()) as {
        blob: { id: string };
        upload: { url: string; headers: { name: string; value: string }[] };
      };
      const headers: Record<string, string> = {};
      for (const h of upload.headers) headers[h.name] = h.value;
      expect((await fetch(upload.url, { method: 'PUT', headers, body: new Uint8Array([1, 2, 3]) })).status).toBe(200);

      let caught: unknown;
      try {
        await fetch(`/v1/blobs/${blob.id}/complete`, { method: 'POST', headers: { cookie } });
      } catch (err) {
        caught = err;
      }
      expect(isSecureContextError(caught)).toBe(true);
      expect((caught as Error).message).toBe(SECURE_CONTEXT_MESSAGE);
    } finally {
      restore();
    }
  });
});
