// The demo's cross-org call meeting, as the server keeps it (docs/calendar-meetings.md "Cross-org calls"):
// the meeting has no org, each person's participant row carries their own org, and a person of the other
// org reads and joins it while outsiders get 404.
import { describe, expect, it } from 'bun:test';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();

  async function person(orgId: string, displayName: string, role: 'member' | 'admin' = 'member'): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId });
    const user = store.users.get(userId);
    if (!user) throw new Error(`no user ${userId}`);
    user.displayName = displayName;
    store.findMembership(orgId, userId)!.role = role;
    const token = `session-${userId}`;
    store.createSession(token, userId, orgId);
    return { userId, orgId, cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Two orgs with an accepted external contact between `a` and `b`, and the ext_dm between them. */
  async function extDmPair() {
    const orgA = await fixtures.createOrg('Platform Org');
    const orgB = await fixtures.createOrg('Northstar Studio');
    const a = await person(orgA, 'Jordan Lee');
    const b = await person(orgB, 'Taylor Scott');
    expect((await call(a, 'POST', '/v1/contacts/external', { email: store.users.get(b.userId)!.email })).status).toBe(202);
    const incoming = (await (await call(b, 'GET', '/v1/contacts/external?limit=200')).json()) as {
      data: Array<{ id: string; direction: string }>;
    };
    const request = incoming.data.find((r) => r.direction === 'incoming')!;
    expect((await call(b, 'POST', `/v1/contacts/external/${request.id}/accept`, {})).status).toBe(200);
    const ext = (await (await call(a, 'POST', '/v1/conversations', { kind: 'ext_dm', userId: b.userId })).json()) as {
      id: string;
    };
    return { orgA, orgB, a, b, conversationId: ext.id };
  }

  return { store, fixtures, person, call, extDmPair };
}

describe('a cross-org ext_dm call meeting in the demo', () => {
  it('lets the peer of the other org read the meeting and join it', async () => {
    const { call, extDmPair } = setup();
    const { a, b, conversationId } = await extDmPair();

    const started = await call(a, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() });
    expect(started.status).toBe(201);
    const { id: callId, meetingId } = (await started.json()) as { id: string; meetingId: string };
    expect((await call(b, 'POST', `/v1/calls/${callId}/accept`, { clientId: crypto.randomUUID() })).status).toBe(200);

    const read = await call(b, 'GET', `/v1/meetings/${meetingId}`);
    expect(read.status).toBe(200);
    const joined = await call(b, 'POST', `/v1/meetings/${meetingId}/join`, {});
    expect(joined.status).toBe(200);
  });

  it('gives the join token metadata with no org id, and an in-org call keeps its org id', async () => {
    const { store, fixtures, person, call, extDmPair } = setup();
    const { a, b, conversationId } = await extDmPair();
    const started = (await (
      await call(a, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as { id: string; meetingId: string };
    await call(b, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() });

    const metadataOf = async (who: Person): Promise<Record<string, unknown>> => {
      const res = await call(who, 'POST', `/v1/meetings/${started.meetingId}/join`, {});
      expect(res.status).toBe(200);
      const { token } = (await res.json()) as { token: string };
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { metadata: string };
      return JSON.parse(claims.metadata) as Record<string, unknown>;
    };
    expect(await metadataOf(a)).toEqual({ meetingId: started.meetingId, userId: a.userId });
    expect(await metadataOf(b)).toEqual({ meetingId: started.meetingId, userId: b.userId });

    // An in-org call keeps the org id in its join metadata.
    const orgId = await fixtures.createOrg('Inside Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');
    const dm = (await (await call(jordan, 'POST', '/v1/conversations', { kind: 'dm', userId: chris.userId })).json()) as {
      id: string;
    };
    const inOrg = (await (
      await call(jordan, 'POST', '/v1/calls', { conversationId: dm.id, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as { meetingId: string };
    const res = await call(jordan, 'POST', `/v1/meetings/${inOrg.meetingId}/join`, {});
    const { token } = (await res.json()) as { token: string };
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { metadata: string };
    expect(JSON.parse(claims.metadata)).toEqual({ meetingId: inOrg.meetingId, userId: jordan.userId, orgId });
    expect(store.meetings.meetings.get(inOrg.meetingId)?.orgId).toBe(orgId);
  });

  it('lists the cross-org meeting to each side, in that side\'s own list, and never names an org', async () => {
    const { call, extDmPair } = setup();
    const { a, b, orgA, orgB, conversationId } = await extDmPair();
    const started = (await (
      await call(a, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() })
    ).json()) as { id: string; meetingId: string };
    await call(b, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() });

    for (const who of [a, b]) {
      const res = await call(who, 'GET', '/v1/meetings?limit=50');
      expect(res.status).toBe(200);
      const text = await res.text();
      const page = JSON.parse(text) as { data: Array<{ id: string }> };
      expect(page.data.map((m) => m.id)).toContain(started.meetingId);
      expect(text).not.toContain(orgA);
      expect(text).not.toContain(orgB);
    }
  });

  it('answers 404 to an admin of either org who is not in the conversation, on the meeting and the join', async () => {
    const { store, person, call, extDmPair } = setup();
    const { a, b, orgA, orgB, conversationId } = await extDmPair();
    const started = (await (
      await call(a, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as { id: string; meetingId: string };
    await call(b, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() });

    const outsiderA = await person(orgA, 'Sam Admin', 'admin');
    const outsiderB = await person(orgB, 'Chris Admin', 'admin');
    expect(store.findMembership(outsiderA.orgId, outsiderA.userId)!.role).toBe('admin');
    for (const outsider of [outsiderA, outsiderB]) {
      const read = await call(outsider, 'GET', `/v1/meetings/${started.meetingId}`);
      expect(read.status).toBe(404);
      const join = await call(outsider, 'POST', `/v1/meetings/${started.meetingId}/join`, {});
      expect(join.status).toBe(404);
    }
  });
});
