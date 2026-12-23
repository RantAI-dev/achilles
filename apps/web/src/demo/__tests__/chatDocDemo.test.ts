// What the contract suite (tests/contract/doc-from-chat*) does not reach on the demo door: who is
// framed when a chat grant goes, who learns the chat's name, and the card's long title.
import { describe, expect, it } from 'bun:test';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

async function setup() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();
  const orgId = await fixtures.createOrg('Demo Org');
  const otherOrgId = await fixtures.createOrg('Partner Org');

  async function person(role = 'member', org = orgId): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId: org, role });
    const token = `session-${userId}`;
    store.createSession(token, userId, org);
    return { userId, orgId: org, cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return demoFetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function channel(owner: Person, members: Person[]): Promise<string> {
    const res = await call(owner, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Tim peluncuran',
      memberIds: members.map((m) => m.userId),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function docFrom(who: Person, conversationId: string, title = 'Rencana peluncuran'): Promise<string> {
    const res = await call(who, 'POST', `/v1/conversations/${conversationId}/docs`, { title });
    expect(res.status).toBe(201);
    return ((await res.json()) as { asset: { id: string } }).asset.id;
  }

  async function chatGrant(who: Person, assetId: string) {
    const res = await call(who, 'GET', `/v1/workspace/assets/${assetId}/grants`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as { data: { id: string; subject: { type: string; displayName: string | null } }[] };
    return page.data.find((g) => g.subject.type === 'conversation')!;
  }

  function framesTo(who: Person): string[] {
    const types: string[] = [];
    store.eventBus.subscribeUser(who.orgId, who.userId, (frame) => {
      if (frame.type === 'event') types.push(frame.event.type);
    });
    return types;
  }

  return { store, demoFetch, orgId, otherOrgId, person, call, channel, docFrom, chatGrant, framesTo };
}

describe('a Doc created from a chat, demo door', () => {
  it('frames a removed chat grant to its members, never to a guest or another organization', async () => {
    const t = await setup();
    const [owner, member, guest] = [await t.person(), await t.person(), await t.person('guest')];
    const outsider = await t.person('member', t.otherOrgId);
    const chatId = await t.channel(owner, [member, guest]);
    // A roster row of another organization, as an external group holds it.
    const conv = t.store.chat.conversations.get(chatId)!;
    conv.members.push({ ...conv.members[0]!, orgId: outsider.orgId, userId: outsider.userId, role: 'member' });
    const assetId = await t.docFrom(owner, chatId);
    const grant = await t.chatGrant(owner, assetId);
    const [toMember, toGuest, toOutsider] = [t.framesTo(member), t.framesTo(guest), t.framesTo(outsider)];

    const removed = await t.call(owner, 'DELETE', `/v1/workspace/assets/${assetId}/grants/${grant.id}`);

    expect(removed.status).toBe(204);
    expect(toMember).toContain('permission.revoked');
    expect([...toGuest, ...toOutsider]).not.toContain('permission.revoked');
  });

  it('names the chat only to a reader who is in it', async () => {
    const t = await setup();
    const [owner, member, admin] = [await t.person(), await t.person(), await t.person('admin')];
    const assetId = await t.docFrom(owner, await t.channel(owner, [member]));
    // Only people who may share read the list: a Space everybody edits lets all three.
    const space = await t.call(admin, 'POST', '/v1/workspace/spaces', {
      name: 'Operasional',
      visibility: 'company',
      defaultAccess: 'edit',
    });
    expect(space.status).toBe(201);
    const { id: spaceId } = (await space.json()) as { id: string };
    expect((await t.call(owner, 'POST', `/v1/workspace/assets/${assetId}/move`, { spaceId })).status).toBe(200);

    expect((await t.chatGrant(member, assetId)).subject.displayName).toBe('Tim peluncuran');
    expect((await t.chatGrant(admin, assetId)).subject.displayName).toBeNull();
  });

  it('cuts a title longer than a card holds, and keeps the asset title whole', async () => {
    const t = await setup();
    const owner = await t.person();
    const chatId = await t.channel(owner, []);
    const title = 'é'.repeat(201);

    const assetId = await t.docFrom(owner, chatId, title);

    const card = t.store.chat.messagesByConversation.get(chatId)!.find((m) => m.card)!.card!;
    expect(card.title).toBe(`${'é'.repeat(199)}…`);
    expect(t.store.workspace.assets.get(assetId)!.title).toBe(title);
  });

  it('judges the chat again once the body has arrived', async () => {
    const t = await setup();
    const [owner, member] = [await t.person(), await t.person()];
    const chatId = await t.channel(owner, [member]);
    const payload = JSON.stringify({ title: 'Rencana peluncuran' });
    const create = (body: BodyInit) => {
      const headers = { cookie: member.cookie, 'content-type': 'application/json', 'idempotency-key': 'plan-1' };
      return t.demoFetch(`/v1/conversations/${chatId}/docs`, { method: 'POST', headers, body });
    };
    expect((await create(payload)).status).toBe(201);
    // The member is removed while the body of their repeat is still on the way.
    const pull = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const path = `/v1/conversations/${chatId}/members/${member.userId}`;
      expect((await t.call(owner, 'DELETE', path)).status).toBe(204);
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    };

    const repeat = await create(new ReadableStream({ pull }, { highWaterMark: 0 }));

    expect(repeat.status).toBe(404);
  });

  it('hints each person who leaves, is removed or loses the chat to a dissolve, guests too', async () => {
    const t = await setup();
    const [owner, leaver, removed] = [await t.person(), await t.person(), await t.person()];
    const guest = await t.person('guest');
    const chatId = await t.channel(owner, [leaver, removed, guest]);
    const frames = [leaver, removed, guest, owner].map((who) => t.framesTo(who));
    const path = `/v1/conversations/${chatId}`;

    expect((await t.call(leaver, 'POST', `${path}/leave`)).status).toBe(204);
    expect((await t.call(owner, 'DELETE', `${path}/members/${removed.userId}`)).status).toBe(204);
    expect((await t.call(owner, 'POST', `${path}/dissolve`)).status).toBe(204);

    const hints = frames.map((types) => types.filter((type) => type === 'permission.revoked').length);
    expect(hints).toEqual([1, 1, 1, 1]);
  });
});
