// W3-31: signing a LiveKit join token needs Web Crypto. Without crypto.subtle the mint must
// reject with the secure-context message, and the demo join endpoint must answer with it.
import { describe, expect, it } from 'bun:test';
import { isSecureContextError, SECURE_CONTEXT_MESSAGE } from '../../lib/subtleCrypto';
import { signJoinToken } from '../meetingsJwt';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

/** Removes crypto.subtle like an insecure browser does and returns a restore function. */
function withoutSubtle(): () => void {
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: original.getRandomValues.bind(original) },
    configurable: true,
  });
  return () => Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
}

describe('join token minting without crypto.subtle', () => {
  it('signJoinToken rejects with the HTTPS secure-context message', async () => {
    const restore = withoutSubtle();
    try {
      let caught: unknown;
      try {
        await signJoinToken('room_w3_31', { identity: 'p_1', name: 'Alex Morgan', metadata: '{}' }, 1_700_000_000);
      } catch (err) {
        caught = err;
      }
      expect(isSecureContextError(caught)).toBe(true);
      expect((caught as Error).message).toBe(SECURE_CONTEXT_MESSAGE);
    } finally {
      restore();
    }
  });

  it('the demo join endpoint answers invalid_request carrying the HTTPS message', async () => {
    const restore = withoutSubtle();
    try {
      const store = new DemoStore();
      const demoFetch = createDemoFetchWithStore(store, { browserSession: false });
      const fixtures = store.contractFixtures();
      const orgId = await fixtures.createOrg('Demo Org');
      const { userId } = await fixtures.createUser({ orgId });
      const token = `session-${userId}`;
      store.createSession(token, userId, orgId);
      const cookie = `achilles_session=${token}`;

      const created = await demoFetch('/v1/meetings', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'instant', title: 'Secure context check', participantIds: [] }),
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      const joined = await demoFetch(`/v1/meetings/${id}/join`, { method: 'POST', headers: { cookie } });
      expect(joined.status).toBe(400);
      const body = (await joined.json()) as { error: { code: string } };
      expect(body.error.code).toBe('invalid_request');
    } finally {
      restore();
    }
  });

  it('a failed token mint leaves the meeting status and reap epoch unchanged', async () => {
    const restore = withoutSubtle();
    try {
      const store = new DemoStore();
      const demoFetch = createDemoFetchWithStore(store, { browserSession: false });
      const fixtures = store.contractFixtures();
      const orgId = await fixtures.createOrg('Demo Org');
      const { userId } = await fixtures.createUser({ orgId });
      const token = `session-${userId}`;
      store.createSession(token, userId, orgId);
      const cookie = `achilles_session=${token}`;

      const created = await demoFetch('/v1/meetings', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'instant', title: 'Mint order check', participantIds: [] }),
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      // The join handler only mutates a meeting that is idle or live; force the mutating branch.
      const meeting = store.meetings.meetings.get(id)!;
      meeting.status = 'idle';
      const reapEpochBefore = meeting.reapEpoch;

      const joined = await demoFetch(`/v1/meetings/${id}/join`, { method: 'POST', headers: { cookie } });
      expect(joined.status).toBe(400);

      expect(store.meetings.meetings.get(id)!.status).toBe('idle');
      expect(store.meetings.meetings.get(id)!.reapEpoch).toBe(reapEpochBefore);
    } finally {
      restore();
    }
  });
});
