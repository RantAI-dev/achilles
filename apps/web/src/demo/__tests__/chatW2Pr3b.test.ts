import { describe, expect, it } from 'bun:test';
import { createDemoFetchWithStore } from '../transport';
import { DemoStore } from '../store';
import { buildSystemMessageBody } from '../chatSystemMessages';

type FetchFn = ReturnType<typeof createDemoFetchWithStore>;

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

async function createAuthedUser(store: DemoStore, orgId: string, role: 'member' | 'admin' | 'guest' = 'member'): Promise<Person> {
  const user = await store.contractFixtures().createUser({ orgId, role });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { userId: user.userId, orgId, cookie: `achilles_session=${token}` };
}

async function req(
  fetchFn: FetchFn,
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<Response> {
  return fetchFn(path, {
    method,
    headers: {
      cookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

/** A member of a fresh org who becomes an accepted external contact of `host`. */
async function makeContact(store: DemoStore, fetchFn: FetchFn, host: Person): Promise<Person> {
  const orgId = await store.contractFixtures().createOrg();
  const contact = await createAuthedUser(store, orgId, 'member');
  await req(fetchFn, 'POST', '/v1/contacts/external', host.cookie, { email: contactEmails(store, contact.userId) });
  const incoming = (await (
    await req(fetchFn, 'GET', '/v1/contacts/external?limit=200', contact.cookie)
  ).json()) as { data: Array<{ id: string; direction: string }> };
  const row = incoming.data.find((r) => r.direction === 'incoming');
  if (!row) throw new Error('no incoming contact request');
  await req(fetchFn, 'POST', `/v1/contacts/external/${row.id}/accept`, contact.cookie);
  return contact;
}

function contactEmails(store: DemoStore, userId: string): string {
  return store.users.get(userId)!.email;
}

async function createExternalGroup(
  fetchFn: FetchFn,
  who: Person,
  memberIds: string[]
): Promise<{ id: string }> {
  const res = await req(fetchFn, 'POST', '/v1/conversations', who.cookie, {
    kind: 'channel',
    name: 'ext room',
    isExternal: true,
    memberIds,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

describe('demo chat W2 PR3b system message bodies', () => {
  it('sorts names by lower-case name then id, caps at three, and ends long lists with 1 other / N others', async () => {
    const store = new DemoStore();
    const actorId = '11111111-1111-4111-8111-111111111111';
    const mk = async (id: string, name: string): Promise<string> => {
      store.users.set(id, { ...store.users.get(actorId)!, id, displayName: name });
      return id;
    };

    // Sorting ignores case: "amy" before "Zed".
    const zed = await mk('21111111-1111-4111-8111-111111111111', 'Zed');
    const amy = await mk('31111111-1111-4111-8111-111111111111', 'amy');
    expect(buildSystemMessageBody(store, 'members_added', actorId, [zed, amy])).toBe(
      'Someone added amy and Zed.'
    );
    expect(buildSystemMessageBody(store, 'member_removed', actorId, [zed])).toBe(
      'Someone removed Zed.'
    );
    expect(buildSystemMessageBody(store, 'member_left', amy, [amy])).toBe('amy left.');

    // Three names join as "A, B and C"; four end with "and 1 other", five with "and 2 others".
    const a = await mk('41111111-1111-4111-8111-111111111111', 'Ann');
    const b = await mk('51111111-1111-4111-8111-111111111111', 'Bob');
    const c = await mk('61111111-1111-4111-8111-111111111111', 'Cal');
    const d = await mk('71111111-1111-4111-8111-111111111111', 'Dee');
    const e = await mk('81111111-1111-4111-8111-111111111111', 'Eli');
    expect(buildSystemMessageBody(store, 'members_added', actorId, [a, b, c])).toBe(
      'Someone added Ann, Bob and Cal.'
    );
    expect(buildSystemMessageBody(store, 'members_added', actorId, [a, b])).toBe(
      'Someone added Ann and Bob.'
    );
    expect(buildSystemMessageBody(store, 'members_added', actorId, [a, b, c, d])).toBe(
      'Someone added Ann, Bob, Cal and 1 other.'
    );
    expect(buildSystemMessageBody(store, 'members_added', actorId, [a, b, c, d, e])).toBe(
      'Someone added Ann, Bob, Cal and 2 others.'
    );
  });
});

describe('demo chat W2 PR3b external groups and routes 7/12/25', () => {
  it('creates an external group whose contact keeps their own org, and refuses guests and bad flags', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const fx = store.contractFixtures();
    const orgId = await fx.createOrg();
    const host = await createAuthedUser(store, orgId, 'member');
    const contact = await makeContact(store, fetchFn, host);

    const room = await createExternalGroup(fetchFn, host, [contact.userId]);
    const conv = store.chat.conversations.get(room.id)!;
    expect(conv.kind).toBe('channel');
    expect(conv.isExternal).toBe(true);
    expect(conv.orgId).toBe(host.orgId);
    expect(conv.members.map((m) => [m.orgId, m.userId])).toEqual([
      [host.orgId, host.userId],
      [contact.orgId, contact.userId],
    ]);
    const rendered = (await (
      await req(fetchFn, 'GET', `/v1/conversations/${room.id}`, host.cookie)
    ).json()) as { isExternal: boolean; hasExternalGuests: boolean; createdBy: string };
    expect(rendered).toMatchObject({ isExternal: true, hasExternalGuests: true, createdBy: host.userId });

    // A guest creator is 403; a non-boolean isExternal and a stranger are 400 on the right fields.
    const guest = await createAuthedUser(store, orgId, 'guest');
    expect(
      (await req(fetchFn, 'POST', '/v1/conversations', guest.cookie, { kind: 'channel', name: 'x', isExternal: true, memberIds: [] })).status
    ).toBe(403);
    const badFlag = await req(fetchFn, 'POST', '/v1/conversations', host.cookie, {
      kind: 'channel',
      name: 'x',
      isExternal: 'yes',
      memberIds: [],
    });
    expect(badFlag.status).toBe(400);
    expect(((await badFlag.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/isExternal');
    const stranger = await createAuthedUser(store, await fx.createOrg(), 'member');
    const badMember = await req(fetchFn, 'POST', '/v1/conversations', host.cookie, {
      kind: 'channel',
      name: 'x',
      isExternal: true,
      memberIds: [stranger.userId],
    });
    expect(badMember.status).toBe(400);
    expect(((await badMember.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/memberIds/0');
  });

  it('prefers the caller org when a contact is also a colleague, and applies the third-org rule on route 7', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const fx = store.contractFixtures();
    const orgId = await fx.createOrg();
    const host = await createAuthedUser(store, orgId, 'member');

    // Connected while in their own org, then added to the caller's org: route 2 keeps rule 1.
    const both = await makeContact(store, fetchFn, host);
    await fx.addMembership(orgId, both.userId, 'member');
    const room = await createExternalGroup(fetchFn, host, [both.userId]);
    const row = store.chat.conversations.get(room.id)!.members.find((m) => m.userId === both.userId)!;
    expect(row.orgId).toBe(host.orgId);

    // A contact org joins only through the host or an org already in the group: the contact in a
    // second org (their session org matches their roster row) tries to add their own contact from a
    // third org, which is refused; the host then adds that person as its own contact and it works.
    const contactB = await makeContact(store, fetchFn, host);
    await req(fetchFn, 'POST', `/v1/conversations/${room.id}/members`, host.cookie, {
      userIds: [contactB.userId],
    });
    const thirdOrg = await fx.createOrg();
    const third = await createAuthedUser(store, thirdOrg, 'member');
    const thirdEmail = store.users.get(third.userId)!.email;
    await req(fetchFn, 'POST', '/v1/contacts/external', contactB.cookie, { email: thirdEmail });
    const incoming = (await (
      await req(fetchFn, 'GET', '/v1/contacts/external?limit=200', third.cookie)
    ).json()) as { data: Array<{ id: string; direction: string }> };
    await req(
      fetchFn,
      'POST',
      `/v1/contacts/external/${incoming.data.find((r) => r.direction === 'incoming')!.id}/accept`,
      third.cookie
    );

    const refused = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/members`, contactB.cookie, {
      userIds: [third.userId],
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/userIds/0');

    // The host adds the same third-org person as its own contact and the add succeeds with a system message.
    await req(fetchFn, 'POST', '/v1/contacts/external', host.cookie, { email: thirdEmail });
    const hostIncoming = (await (
      await req(fetchFn, 'GET', '/v1/contacts/external?limit=200', third.cookie)
    ).json()) as { data: Array<{ id: string; direction: string; status: string }> };
    const pending = hostIncoming.data.find((r) => r.direction === 'incoming' && r.status === 'pending');
    if (pending) await req(fetchFn, 'POST', `/v1/contacts/external/${pending.id}/accept`, third.cookie);

    const before = store.chat.conversations.get(room.id)!.lastSeq;
    const added = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/members`, host.cookie, {
      userIds: [third.userId],
    });
    expect(added.status).toBe(200);
    const conv = store.chat.conversations.get(room.id)!;
    expect(conv.members.some((m) => m.orgId === thirdOrg && m.userId === third.userId)).toBe(true);
    const messages = store.chat.messagesByConversation.get(room.id)!;
    const sys = messages[messages.length - 1];
    expect(sys.kind).toBe('system');
    expect(sys.body).toMatch(/ added .*\.$/);
    expect(sys.system).toMatchObject({ type: 'members_added', actorId: host.userId, userIds: [third.userId] });
    expect(conv.lastSeq).toBe(before + 1);
    // The actor's cursor moved to the system message.
    const hostRow = conv.members.find((m) => m.userId === host.userId)!;
    expect(hostRow.lastReadSeq).toBe(conv.lastSeq);
  });

  it('writes member_left on leave and runs route 25 checks in order', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const fx = store.contractFixtures();
    const orgId = await fx.createOrg();
    const owner = await createAuthedUser(store, orgId, 'owner');
    const plain = await createAuthedUser(store, orgId, 'member');
    const contact = await makeContact(store, fetchFn, owner);
    const room = await createExternalGroup(fetchFn, owner, [contact.userId, plain.userId]);

    // An internal channel follows the W2-9 role rules and writes no system message.
    const internalRes = await req(fetchFn, 'POST', '/v1/conversations', owner.cookie, {
      kind: 'channel',
      name: 'internal',
      memberIds: [plain.userId],
    });
    const internal = (await internalRes.json()) as { id: string };
    const internalSeq = store.chat.conversations.get(internal.id)!.lastSeq;
    expect(
      (await req(fetchFn, 'DELETE', `/v1/conversations/${internal.id}/members/${plain.userId}`, owner.cookie)).status
    ).toBe(204);
    expect(store.chat.conversations.get(internal.id)!.lastSeq).toBe(internalSeq);

    const malformed = await req(fetchFn, 'DELETE', `/v1/conversations/${room.id}/members/nope`, owner.cookie);
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('userId');

    expect((await req(fetchFn, 'DELETE', `/v1/conversations/${room.id}/members/${owner.userId}`, owner.cookie)).status).toBe(409);
    // A plain host member holds no group role and is not an admin of the contact's org.
    expect((await req(fetchFn, 'DELETE', `/v1/conversations/${room.id}/members/${contact.userId}`, plain.cookie)).status).toBe(403);

    const removedAt = store.chat.conversations.get(room.id)!.lastSeq;
    expect((await req(fetchFn, 'DELETE', `/v1/conversations/${room.id}/members/${contact.userId}`, owner.cookie)).status).toBe(204);
    const conv = store.chat.conversations.get(room.id)!;
    expect(conv.members.some((m) => m.userId === contact.userId)).toBe(false);
    const messages = store.chat.messagesByConversation.get(room.id)!;
    const sys = messages[messages.length - 1];
    expect(sys.system).toMatchObject({ type: 'member_removed', actorId: owner.userId, userIds: [contact.userId] });
    expect(conv.lastSeq).toBe(removedAt + 1);
    expect(await fx.auditActions(orgId)).toContain('conversation.member_removed');

    // Leaving (route 12) writes member_left naming the leaver.
    expect((await req(fetchFn, 'POST', `/v1/conversations/${room.id}/leave`, plain.cookie)).status).toBe(204);
    const sysAfterLeave = store.chat.messagesByConversation.get(room.id)!.at(-1)!;
    expect(sysAfterLeave.system).toMatchObject({ type: 'member_left', actorId: plain.userId, userIds: [plain.userId] });
    expect(sysAfterLeave.body).toMatch(/ left\.$/);
  });
});

describe('demo chat W2 PR3b cards (routes 26 and 27)', () => {
  it('creates a poll, votes, moves votes, closes, and shares the route-8 idempotency key space', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const fx = store.contractFixtures();
    const orgId = await fx.createOrg();
    const author = await createAuthedUser(store, orgId, 'member');
    const voter = await createAuthedUser(store, orgId, 'member');
    const guest = await createAuthedUser(store, orgId, 'guest');
    const roomRes = await req(fetchFn, 'POST', '/v1/conversations', author.cookie, {
      kind: 'channel',
      name: 'cards',
      memberIds: [voter.userId, guest.userId],
    });
    const room = (await roomRes.json()) as { id: string };

    // A guest cannot create but the shape errors point at the right fields.
    expect(
      (await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, guest.cookie, { cardType: 'chat.poll', input: { question: 'Q', options: ['A', 'B'] } }, { 'idempotency-key': 'k-guest' })).status
    ).toBe(403);
    const noKey = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, { cardType: 'chat.nope', input: {} });
    expect(noKey.status).toBe(400);
    const noKeyFields = ((await noKey.json()) as { error: { errors: { field: string }[] } }).error.errors.map((e) => e.field);
    expect(new Set(noKeyFields)).toEqual(new Set(['Idempotency-Key', '/cardType']));

    const dup = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
      cardType: 'chat.poll',
      input: { question: 'Q', options: ['A', 'A'] },
    }, { 'idempotency-key': 'k-dup' });
    expect(((await dup.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/input/options/1');

    // Create, replay with the same key, and a route-8 collision on the same key.
    const key = 'k-shared';
    const created = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
      cardType: 'chat.poll',
      input: { question: 'Lunch?', options: ['A', 'B'] },
    }, { 'idempotency-key': key });
    expect(created.status).toBe(201);
    const card = (await created.json()) as {
      id: string;
      kind: string;
      body: string;
      rev: number;
      card: { cardType: string; title: string; status: string | null; fields: { label: string; value: string }[]; actions: { id: string; label: string; value: { optionId?: string } | null; isDisabled: boolean; allowedUserIds: string[] | null; selectedUserIds: string[] }[] };
    };
    expect(card.kind).toBe('card');
    expect(card.body).toBe('Lunch?');
    expect(card.card.cardType).toBe('chat.poll');
    expect(card.card.actions.map((a) => a.id)).toEqual(['vote', 'vote', 'close']);
    expect(card.card.actions[2]).toMatchObject({ label: 'Close poll', allowedUserIds: [author.userId] });
    expect(card.card.actions[2].value).toBeNull();

    const replay = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
      cardType: 'chat.poll',
      input: { options: ['A', 'B'], question: 'Lunch?' },
    }, { 'idempotency-key': key });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(card.id);

    const textOnKey = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages`, author.cookie, { body: 'plain' }, { 'idempotency-key': 'k-text' });
    expect(textOnKey.status).toBe(201);
    expect(
      (await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
        cardType: 'chat.poll',
        input: { question: 'Q', options: ['A', 'B'] },
      }, { 'idempotency-key': 'k-text' })).status
    ).toBe(409);

    const optionA = card.card.actions.find((a) => a.label === 'A')!.value!.optionId!;
    const vote = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, voter.cookie, {
      actionId: 'vote',
      value: { optionId: optionA },
    });
    expect(vote.status).toBe(200);
    const voted = (await vote.json()) as typeof card;
    expect(voted.rev).toBe(1);
    expect(voted.card.fields.find((f) => f.label === 'A')!.value).toBe('1');
    expect(voted.card.actions.find((a) => a.label === 'A')!.selectedUserIds).toEqual([voter.userId]);

    // The same option again is a no-op with no rev change.
    const again = (await (
      await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, voter.cookie, {
        actionId: 'vote',
        value: { optionId: optionA },
      })
    ).json()) as typeof card;
    expect(again.rev).toBe(1);

    // An unknown option id is 400 on /value/optionId; a text message is 409.
    const badOption = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, voter.cookie, {
      actionId: 'vote',
      value: { optionId: 'o99' },
    });
    expect(badOption.status).toBe(400);
    expect(((await badOption.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/value/optionId');

    // Only the author closes; a closed poll refuses votes; closing twice changes nothing.
    expect(
      (await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, voter.cookie, { actionId: 'close' })).status
    ).toBe(403);
    const closedRes = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, { actionId: 'close' });
    expect(closedRes.status).toBe(200);
    const closed = (await closedRes.json()) as typeof card;
    expect(closed.card.status).toBe('Closed');
    expect(closed.card.actions.every((a) => a.isDisabled)).toBe(true);
    expect(closed.rev).toBe(2);
    expect(
      (await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, voter.cookie, {
        actionId: 'vote',
        value: { optionId: optionA },
      })).status
    ).toBe(409);
    const reclose = (await (
      await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, { actionId: 'close' })
    ).json()) as typeof card;
    expect(reclose.rev).toBe(2);

    // An unknown action id is 400 on /actionId; a text message is 409 on route 27.
    const badAction = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, { actionId: 'nope' });
    expect(((await badAction.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/actionId');
    const textId = ((await textOnKey.json()) as { id: string }).id;
    expect(
      (await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${textId}/card-actions`, author.cookie, { actionId: 'vote' })).status
    ).toBe(409);
  });
});

describe('demo chat W2 PR3b review fixes', () => {
  it('replays nothing across a card and a text send that share an Idempotency-Key (route 8 vs 26)', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const author = await createAuthedUser(store, orgId, 'member');
    const room = (await (
      await req(fetchFn, 'POST', '/v1/conversations', author.cookie, { kind: 'channel', name: 'keys', memberIds: [] })
    ).json()) as { id: string };

    // Card first: the text send with the same key, whose body equals the card title, is 409.
    const card = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
      cardType: 'chat.poll',
      input: { question: 'Lunch?', options: ['A', 'B'] },
    }, { 'idempotency-key': 'k-card-first' });
    expect(card.status).toBe(201);
    const sameTextKey = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages`, author.cookie, { body: 'Lunch?' }, { 'idempotency-key': 'k-card-first' });
    expect(sameTextKey.status).toBe(409);
  });

  it('resolves existing external members before skipping them: 400 when no longer resolvable, silent when still resolvable', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const host = await createAuthedUser(store, orgId, 'member');
    const contact = await makeContact(store, fetchFn, host);
    const room = await createExternalGroup(fetchFn, host, [contact.userId]);
    const lastSeq = store.chat.conversations.get(room.id)!.lastSeq;

    // Still a resolvable contact: 200, no addition, and no system message naming them.
    const stillThere = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/members`, host.cookie, {
      userIds: [contact.userId],
    });
    expect(stillThere.status).toBe(200);
    expect(store.chat.conversations.get(room.id)!.lastSeq).toBe(lastSeq);

    // Became a guest in their own org: no longer resolvable, so 400 on /userIds/0.
    store.findMembership(contact.orgId, contact.userId)!.role = 'guest';
    const revoked = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/members`, host.cookie, {
      userIds: [contact.userId],
    });
    expect(revoked.status).toBe(400);
    expect(((await revoked.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/userIds/0');
  });

  it('reports hasExternalGuests for an external group that holds a guest in the host org', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const host = await createAuthedUser(store, orgId, 'member');
    const colleague = await createAuthedUser(store, orgId, 'member');
    const room = await createExternalGroup(fetchFn, host, [colleague.userId]);

    const before = (await (await req(fetchFn, 'GET', `/v1/conversations/${room.id}`, host.cookie)).json()) as { hasExternalGuests: boolean };
    expect(before.hasExternalGuests).toBe(false);

    store.findMembership(orgId, colleague.userId)!.role = 'guest';
    const after = (await (await req(fetchFn, 'GET', `/v1/conversations/${room.id}`, host.cookie)).json()) as { hasExternalGuests: boolean };
    expect(after.hasExternalGuests).toBe(true);
  });

  it('refuses unknown input keys on /input/<key> for a poll, with the pointer escaped', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const author = await createAuthedUser(store, orgId, 'member');
    const room = (await (
      await req(fetchFn, 'POST', '/v1/conversations', author.cookie, { kind: 'channel', name: 'keys2', memberIds: [] })
    ).json()) as { id: string };

    const res = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
      cardType: 'chat.poll',
      input: { question: 'Q', options: ['A', 'B'], extra: 1, 'a/b': 2 },
    }, { 'idempotency-key': 'k-unknown' });
    expect(res.status).toBe(400);
    const fields = ((await res.json()) as { error: { errors: { field: string }[] } }).error.errors.map((e) => e.field);
    expect(fields).toEqual(['/input/a~1b', '/input/extra']);
  });

  it('checks the option before the closed state: unknown option on a closed poll is 400, a known option is 409', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const author = await createAuthedUser(store, orgId, 'member');
    const room = (await (
      await req(fetchFn, 'POST', '/v1/conversations', author.cookie, { kind: 'channel', name: 'closed', memberIds: [] })
    ).json()) as { id: string };
    const card = (await (
      await req(fetchFn, 'POST', `/v1/conversations/${room.id}/cards`, author.cookie, {
        cardType: 'chat.poll',
        input: { question: 'Q', options: ['A', 'B'] },
      }, { 'idempotency-key': 'k-closed' })
    ).json()) as { id: string };
    expect(
      (await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, { actionId: 'close' })).status
    ).toBe(200);

    const unknown = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, {
      actionId: 'vote',
      value: { optionId: 'o99' },
    });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: { errors: { field: string }[] } }).error.errors[0].field).toBe('/value/optionId');

    const padded = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, {
      actionId: 'vote',
      value: { optionId: 'o01' },
    });
    expect(padded.status).toBe(400);

    const known = await req(fetchFn, 'POST', `/v1/conversations/${room.id}/messages/${card.id}/card-actions`, author.cookie, {
      actionId: 'vote',
      value: { optionId: 'o0' },
    });
    expect(known.status).toBe(409);
  });

  it('treats the nil user id on route 25 as a valid UUID with no roster row: 404', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const owner = await createAuthedUser(store, orgId, 'owner');
    const contact = await makeContact(store, fetchFn, owner);
    const room = await createExternalGroup(fetchFn, owner, [contact.userId]);

    const nil = '00000000-0000-0000-0000-000000000000';
    expect(
      (await req(fetchFn, 'DELETE', `/v1/conversations/${room.id}/members/${nil}`, owner.cookie)).status
    ).toBe(404);
  });

  it('removes only from a session in the target org: an owner of that org acting from another org is 403', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat', 'contacts'], browserSession: false });
    const fx = store.contractFixtures();
    const orgA = await fx.createOrg();
    const host = await createAuthedUser(store, orgA, 'owner');
    const actor = await createAuthedUser(store, orgA, 'member');
    const target = await makeContact(store, fetchFn, host);
    const room = await createExternalGroup(fetchFn, host, [actor.userId, target.userId]);

    // The actor is an owner of the target's org (org C) but acts from the org A session.
    await fx.addMembership(target.orgId, actor.userId, 'owner');
    const res = await req(fetchFn, 'DELETE', `/v1/conversations/${room.id}/members/${target.userId}`, actor.cookie);
    expect(res.status).toBe(403);
    expect(store.chat.conversations.get(room.id)!.members.some((m) => m.userId === target.userId)).toBe(true);
  });
});
