import { describe, expect, test } from 'bun:test';
import { DemoStore, type OrgRole } from '../../../store';
import { createDemoFetchWithStore } from '../../../transport';
import { getResourceExtras } from '../state';
import { parseResourceRef } from '../ref';
import { resolveSource } from '../source';
import type { WorkScope } from '../../items/access';

type Person = { userId: string; orgId: string; role: OrgRole; email: string; cookie: string };
type JsonResponse = { status: number; body: unknown };

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false, capabilities: [] });
  const fixtures = store.contractFixtures();
  async function make(orgId: string, role: OrgRole): Promise<Person> {
    const user = await fixtures.createUser({ orgId, role });
    const token = `session-${user.userId}`;
    store.createSession(token, user.userId, orgId);
    return { ...user, role, cookie: `achilles_session=${token}` };
  }
  async function org() {
    const orgId = await fixtures.createOrg();
    const owner = await make(orgId, 'owner');
    const member = await make(orgId, 'member');
    const admin = await make(orgId, 'admin');
    const guest = await make(orgId, 'guest');
    return { orgId, owner, member, admin, guest };
  }
  function api(person: Person) {
    return async (method: string, path: string, body?: unknown, key?: string): Promise<JsonResponse> => {
      const headers: Record<string, string> = { cookie: person.cookie };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET' && method !== 'DELETE') {
        headers['Idempotency-Key'] = key ?? `key-${crypto.randomUUID()}`;
      }
      const res = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
  }
  return { store, org, api };
}

describe('work resources demo: review fixes (items 1 and 5)', () => {
  test('item 1 + r2 p2: context doc writes require manage right and allow unlinking trashed files without Trash access', async () => {
    const { store, org, api } = setup();
    const { owner, admin, member, guest } = await org();
    const ownerApi = api(owner);
    const adminApi = api(admin);
    const memberApi = api(member);
    const guestApi = api(guest);

    const productRes = await ownerApi('POST', '/v1/products', {
      name: 'Company Product',
      visibility: 'company',
      ownerId: owner.userId,
      memberIds: [],
      vision: '',
      audience: '',
    });
    const productId = (productRes.body as { id: string }).id;
    const privateProjRes = await ownerApi('POST', '/v1/projects', {
      name: 'Guest Project',
      key: 'GST',
      description: '',
      color: '#2563eb',
      visibility: 'private',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [guest.userId, member.userId],
      targetOn: null,
    });
    const privateProjId = (privateProjRes.body as { id: string }).id;

    // Non-manager member cannot add documents to product or project.
    const memberAsset = (await memberApi('POST', '/v1/workspace/assets', { kind: 'base', title: 'Member note' })).body as { id: string };
    store.workspace.assets.get(memberAsset.id)!.kind = 'doc';
    const memberAddProd = await memberApi('POST', `/v1/work-contexts/product/${productId}/documents`, {
      assetId: memberAsset.id,
      expectedVersion: 1,
    });
    expect(memberAddProd.status).toBe(403);
    expect((memberAddProd.body as { error: { code: string } }).error.code).toBe('permission_denied');
    const memberAddProj = await memberApi('POST', `/v1/work-contexts/project/${privateProjId}/documents`, {
      assetId: memberAsset.id,
      expectedVersion: 1,
    });
    expect(memberAddProj.status).toBe(403);
    expect((memberAddProj.body as { error: { code: string } }).error.code).toBe('permission_denied');

    // Owner creates an unshared My Drive doc and links it to the product and project.
    const assetRes = await ownerApi('POST', '/v1/workspace/assets', { kind: 'base', title: 'Private note' });
    const assetId = (assetRes.body as { id: string }).id;
    store.workspace.assets.get(assetId)!.kind = 'doc';
    const prodLink = await ownerApi('POST', `/v1/work-contexts/product/${productId}/documents`, {
      assetId,
      expectedVersion: 1,
    });
    expect(prodLink.status).toBe(201);
    const prodLinkId = (prodLink.body as { id: string }).id;
    const projLink = await ownerApi('POST', `/v1/work-contexts/project/${privateProjId}/documents`, {
      assetId,
      expectedVersion: 1,
    });
    expect(projLink.status).toBe(201);
    const projLinkId = (projLink.body as { id: string }).id;

    // Non-manager member gets 403 before link lookup (even for a nonexistent link id).
    const bogusDel = await memberApi(
      'DELETE',
      `/v1/work-contexts/product/${productId}/documents/${crypto.randomUUID()}`,
    );
    expect(bogusDel.status).toBe(403);
    expect((bogusDel.body as { error: { code: string } }).error.code).toBe('permission_denied');

    // While active and unshared, admin (who manages the product) gets 404 trying to unlink.
    expect((await adminApi('DELETE', `/v1/work-contexts/product/${productId}/documents/${prodLinkId}`)).status).toBe(404);

    // Move the file to Trash.
    const asset = store.workspace.assets.get(assetId)!;
    asset.trashedAt = store.nowIso();

    // Guest and non-manager member still get 403 permission_denied.
    const guestDel = await guestApi('DELETE', `/v1/work-contexts/project/${privateProjId}/documents/${projLinkId}`);
    expect(guestDel.status).toBe(403);
    expect((guestDel.body as { error: { code: string } }).error.code).toBe('permission_denied');
    const memberDel = await memberApi('DELETE', `/v1/work-contexts/product/${productId}/documents/${prodLinkId}`);
    expect(memberDel.status).toBe(403);
    expect((memberDel.body as { error: { code: string } }).error.code).toBe('permission_denied');

    // Admin who manages the product can unlink the trashed file without Trash access.
    expect((await adminApi('DELETE', `/v1/work-contexts/product/${productId}/documents/${prodLinkId}`)).status).toBe(204);
  });

  test('item 5: includeParts=true returns every (part, item) pair of a chat room with partType, partId and cursor paging', async () => {
    const { org, api } = setup();
    const { owner, member } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);

    const convRes = await ownerApi('POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Launch room',
      memberIds: [member.userId],
    });
    expect(convRes.status).toBe(201);
    const roomId = (convRes.body as { id: string }).id;
    const m1 = (await ownerApi('POST', `/v1/conversations/${roomId}/messages`, { body: 'First' })).body as { id: string };
    const m2 = (await ownerApi('POST', `/v1/conversations/${roomId}/messages`, { body: 'Second' })).body as { id: string };

    const pubProj = (await ownerApi('POST', '/v1/projects', {
      name: 'Open',
      key: 'OPN',
      description: '',
      color: '#2563eb',
      visibility: 'company',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    })).body as { id: string };
    const privProj = (await ownerApi('POST', '/v1/projects', {
      name: 'Secret',
      key: 'SEC',
      description: '',
      color: '#000000',
      visibility: 'private',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    })).body as { id: string };

    const mkItem = async (title: string, projectId: string) =>
      (await ownerApi('POST', '/v1/work-items', {
        title,
        typeKey: 'task',
        projectId,
        teamId: null,
        parentId: null,
        assigneeId: owner.userId,
        priority: 'medium',
        startOn: null,
        dueOn: null,
        publishOn: null,
        productIds: [],
        featureIds: [],
        fieldValues: {},
      })).body as { id: string; version: number };

    const itemA = await mkItem('Shared item', pubProj.id);
    const itemB = await mkItem('Second item', pubProj.id);
    const hiddenItem = await mkItem('Hidden item', privProj.id);

    const chatSource = (partId: string) => ({
      sourceModule: 'chat',
      resourceType: 'channel',
      resourceId: roomId,
      partType: 'message',
      partId,
      revisionId: null,
    });

    // Link itemA to BOTH m1 and m2, itemB to m1, hiddenItem to m2.
    expect((await ownerApi('POST', `/v1/work-items/${itemA.id}/resource-links`, { expectedVersion: 1, source: chatSource(m1.id) })).status).toBe(201);
    expect((await ownerApi('POST', `/v1/work-items/${itemA.id}/resource-links`, { expectedVersion: 2, source: chatSource(m2.id) })).status).toBe(201);
    expect((await ownerApi('POST', `/v1/work-items/${itemB.id}/resource-links`, { expectedVersion: 1, source: chatSource(m1.id) })).status).toBe(201);
    expect((await ownerApi('POST', `/v1/work-items/${hiddenItem.id}/resource-links`, { expectedVersion: 1, source: chatSource(m2.id) })).status).toBe(201);

    // Existing callers (no includeParts) still deduplicate per itemId.
    const legacy = await memberApi(
      'GET',
      `/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=${roomId}`,
    );
    expect(legacy.status).toBe(200);
    const legacyRows = (legacy.body as { data: Array<{ itemId: string }> }).data;
    expect(legacyRows.map((r) => r.itemId).sort()).toEqual([itemA.id, itemB.id].sort());

    // includeParts=true with limit=2 paginates all 3 readable (part, item) pairs without hiddenItem.
    const page1 = await memberApi(
      'GET',
      `/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=${roomId}&includeParts=true&limit=2`,
    );
    expect(page1.status).toBe(200);
    const p1Body = page1.body as { data: Array<{ itemId: string; partType: string | null; partId: string | null }>; nextCursor: string | null };
    expect(p1Body.data).toHaveLength(2);
    expect(p1Body.nextCursor).toBeTruthy();

    const page2 = await memberApi(
      'GET',
      `/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=${roomId}&includeParts=true&limit=2&cursor=${encodeURIComponent(p1Body.nextCursor!)}`,
    );
    expect(page2.status).toBe(200);
    const p2Body = page2.body as { data: Array<{ itemId: string; partType: string | null; partId: string | null }>; nextCursor: string | null };
    expect(p2Body.data).toHaveLength(1);
    expect(p2Body.nextCursor).toBeNull();

    const allPairs = [...p1Body.data, ...p2Body.data]
      .map((r) => `${r.partType}:${r.partId}:${r.itemId}`)
      .sort();
    expect(allPairs).toEqual(
      [
        `message:${m1.id}:${itemA.id}`,
        `message:${m2.id}:${itemA.id}`,
        `message:${m1.id}:${itemB.id}`,
      ].sort(),
    );
  });

  test('r2 p4: includeParts filters pre-join, reply-to-hidden, and deleted chat messages before paging', async () => {
    const { store, org, api } = setup();
    const { owner, member } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);

    const conv = (await ownerApi('POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Cut room',
      memberIds: [],
    })).body as { id: string };
    expect((await ownerApi('PATCH', `/v1/conversations/${conv.id}/settings`, { historyVisibleToNewMembers: false })).status).toBe(200);

    const m1 = (await ownerApi('POST', `/v1/conversations/${conv.id}/messages`, { body: 'Before join' })).body as { id: string };
    expect((await ownerApi('POST', `/v1/conversations/${conv.id}/members`, { userIds: [member.userId] })).status).toBe(200);
    const m1Reply = (await ownerApi('POST', `/v1/conversations/${conv.id}/messages`, { body: 'Reply to hidden', threadRootId: m1.id })).body as { id: string };
    const m2 = (await ownerApi('POST', `/v1/conversations/${conv.id}/messages`, { body: 'After join 1' })).body as { id: string };
    const mDel = (await ownerApi('POST', `/v1/conversations/${conv.id}/messages`, { body: 'Deleted msg' })).body as { id: string };
    const m3 = (await ownerApi('POST', `/v1/conversations/${conv.id}/messages`, { body: 'After join 2' })).body as { id: string };

    const proj = (await ownerApi('POST', '/v1/projects', {
      name: 'Shared',
      key: 'SHR',
      description: '',
      color: '#2563eb',
      visibility: 'company',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    })).body as { id: string };

    for (const msgId of [m1.id, m1Reply.id, m2.id, mDel.id, m3.id]) {
      const item = (await ownerApi('POST', '/v1/work-items', {
        title: `Task ${msgId}`,
        typeKey: 'task',
        projectId: proj.id,
        teamId: null,
        parentId: null,
        assigneeId: owner.userId,
        priority: 'medium',
        startOn: null,
        dueOn: null,
        publishOn: null,
        productIds: [],
        featureIds: [],
        fieldValues: {},
      })).body as { id: string };
      expect((await ownerApi('POST', `/v1/work-items/${item.id}/resource-links`, {
        expectedVersion: 1,
        source: {
          sourceModule: 'chat',
          resourceType: 'channel',
          resourceId: conv.id,
          partType: 'message',
          partId: msgId,
          revisionId: null,
        },
      })).status).toBe(201);
    }

    // Remove mDel from the conversation to simulate a deleted message.
    const list = store.chat.messagesByConversation.get(conv.id) ?? [];
    store.chat.messagesByConversation.set(conv.id, list.filter((m) => m.id !== mDel.id));

    const res = await memberApi(
      'GET',
      `/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=${conv.id}&includeParts=true&limit=2`,
    );
    expect(res.status).toBe(200);
    const body = res.body as { data: Array<{ partId: string | null }>; nextCursor: string | null };
    expect(body.data).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
    expect(body.data.map((r) => r.partId).sort()).toEqual([m2.id, m3.id].sort());
  });

  test('r2 p8: purging a trashed Workspace asset removes linked contextDocs rows in demo', async () => {
    const { store, org, api } = setup();
    const { orgId, owner } = await org();
    const ownerApi = api(owner);

    const product = (await ownerApi('POST', '/v1/products', {
      name: 'Purge Demo',
      visibility: 'company',
      ownerId: owner.userId,
      memberIds: [],
      vision: '',
      audience: '',
    })).body as { id: string };
    const asset = (await ownerApi('POST', '/v1/workspace/assets', {
      kind: 'base',
      title: 'Purge me',
    })).body as { id: string };
    store.workspace.assets.get(asset.id)!.kind = 'doc';

    expect((await ownerApi('POST', `/v1/work-contexts/product/${product.id}/documents`, {
      assetId: asset.id,
      expectedVersion: 1,
    })).status).toBe(201);
    const workState = store.work.get(orgId)!;
    expect(getResourceExtras(workState).contextDocs.size).toBe(1);

    expect((await ownerApi('POST', `/v1/workspace/assets/${asset.id}/trash`, {})).status).toBe(200);
    expect((await ownerApi('DELETE', `/v1/workspace/assets/${asset.id}`)).status).toBe(204);

    expect(getResourceExtras(workState).contextDocs.size).toBe(0);
    const listed = (await ownerApi('GET', `/v1/work-contexts/product/${product.id}/documents`)).body as { data: unknown[] };
    expect(listed.data).toEqual([]);
  });

  test('meeting source rejects rejected participants and inactive members', async () => {
    const { store, org, api } = setup();
    const { owner, member } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);

    const created = await ownerApi('POST', '/v1/meetings', {
      kind: 'scheduled',
      title: 'Planning',
      participantIds: [member.userId],
      isLobbyEnabled: true,
    });
    expect(created.status).toBe(201);
    const meetingId = (created.body as { id: string }).id;

    const proj = (await ownerApi('POST', '/v1/projects', {
      name: 'Meetings',
      key: 'MTG',
      description: '',
      color: '#2563eb',
      visibility: 'company',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    })).body as { id: string };
    const item = (await ownerApi('POST', '/v1/work-items', {
      title: 'Ref item',
      typeKey: 'task',
      projectId: proj.id,
      teamId: null,
      parentId: null,
      assigneeId: owner.userId,
      priority: 'medium',
      startOn: null,
      dueOn: null,
      publishOn: null,
      productIds: [],
      featureIds: [],
      fieldValues: {},
    })).body as { id: string };

    const meetingSource = {
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: meetingId,
      partType: null,
      partId: null,
      revisionId: null,
    };
    const linked = await ownerApi('POST', `/v1/work-items/${item.id}/resource-links`, {
      expectedVersion: 1,
      source: meetingSource,
    });
    expect(linked.status).toBe(201);

    // Pending participant sees the meeting link.
    const pendingList = (await memberApi('GET', `/v1/work-items/${item.id}/resource-links`)).body as { data: Array<{ title: string }> };
    expect(pendingList.data).toHaveLength(1);
    expect(pendingList.data[0]!.title).toBe('Planning');

    // Rejected participant no longer sees the meeting link.
    const meeting = store.meetings.meetings.get(meetingId)!;
    const pRow = store.meetings.findParticipantOf(meeting, member.orgId, member.userId)!;
    pRow.admissionState = 'rejected';
    const rejectedList = (await memberApi('GET', `/v1/work-items/${item.id}/resource-links`)).body as { data: unknown[] };
    expect(rejectedList.data).toEqual([]);

    // Resetting the row to pending restores visibility.
    pRow.admissionState = 'pending';
    const resetList = (await memberApi('GET', `/v1/work-items/${item.id}/resource-links`)).body as { data: Array<{ title: string }> };
    expect(resetList.data).toHaveLength(1);

    // Deactivated member and inactive user are both rejected by resolveSource.
    const scope = {
      ctx: { store },
      caller: { orgId: member.orgId, userId: member.userId },
    } as unknown as WorkScope;
    const membership = store.findMembership(member.orgId, member.userId)!;
    const prevDeactivated = membership.deactivatedAt;
    try {
      membership.deactivatedAt = store.nowIso();
      expect(resolveSource(scope, meetingSource)).toBeUndefined();
    } finally {
      membership.deactivatedAt = prevDeactivated;
    }
    const user = store.users.get(member.userId)!;
    const prevStatus = user.status;
    try {
      user.status = 'deactivated';
      expect(resolveSource(scope, meetingSource)).toBeUndefined();
    } finally {
      user.status = prevStatus;
    }
    expect(resolveSource(scope, meetingSource)?.title).toBe('Planning');
  });

  test('captures return 404 for hidden project, scope dedupe to readable items, and canonicalize uuid case', async () => {
    const { org, api } = setup();
    const { owner, member, admin } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);
    const adminApi = api(admin);

    const createdMeeting = await ownerApi('POST', '/v1/meetings', {
      kind: 'instant',
      title: 'Action sync',
      participantIds: [member.userId, admin.userId],
    });
    expect(createdMeeting.status).toBe(201);
    const meetingId = (createdMeeting.body as { id: string }).id;

    const privateProj = (await ownerApi('POST', '/v1/projects', {
      name: 'Private',
      key: 'PRV',
      description: '',
      color: '#2563eb',
      visibility: 'private',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [admin.userId],
      targetOn: null,
    })).body as { id: string };
    const memberProj = (await memberApi('POST', '/v1/projects', {
      name: 'Member Private',
      key: 'MBR',
      description: '',
      color: '#2563eb',
      visibility: 'private',
      leadId: member.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    })).body as { id: string };

    const draft = (projectId: string, title: string) => ({
      title,
      typeKey: 'task',
      projectId,
      teamId: null,
      parentId: null,
      assigneeId: null,
      priority: 'medium',
      startOn: null,
      dueOn: null,
      publishOn: null,
      description: '',
      acceptance: '',
      productIds: [],
      featureIds: [],
      labels: [],
      fieldValues: {},
    });
    const actionPartId = crypto.randomUUID();
    const actionSource = (resourceId: string, partId: string = actionPartId) => ({
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId,
      partType: 'action_item',
      partId,
      revisionId: null,
    });

    // Hidden and missing projects both return 404 not_found.
    for (const pid of [privateProj.id, crypto.randomUUID()]) {
      const res = await memberApi('POST', '/v1/work-captures', {
        captureId: crypto.randomUUID(),
        source: actionSource(meetingId),
        targetKind: 'work_item',
        draft: draft(pid, 'Hidden'),
      });
      expect(res.status).toBe(404);
      expect((res.body as { error: { code: string } }).error.code).toBe('not_found');
    }

    // Owner captures into private project using uppercase meeting UUID.
    const first = await ownerApi('POST', '/v1/work-captures', {
      captureId: crypto.randomUUID(),
      source: actionSource(meetingId.toUpperCase()),
      targetKind: 'work_item',
      draft: draft(privateProj.id, 'First'),
    });
    expect(first.status).toBe(201);
    const firstId = (first.body as { targetId: string }).targetId;

    // Member who cannot read owner's item creates their own item.
    const second = await memberApi('POST', '/v1/work-captures', {
      captureId: crypto.randomUUID(),
      source: actionSource(meetingId),
      targetKind: 'work_item',
      draft: draft(memberProj.id, 'Second'),
    });
    expect(second.status).toBe(201);
    expect((second.body as { targetId: string }).targetId).not.toBe(firstId);

    // Admin who can read owner's item gets it back with canonical UUIDs.
    const repeat = await adminApi('POST', '/v1/work-captures', {
      captureId: crypto.randomUUID(),
      source: actionSource(meetingId.toLowerCase(), actionPartId.toUpperCase()),
      targetKind: 'work_item',
      draft: draft(privateProj.id, 'Repeat'),
    });
    expect(repeat.status).toBe(200);
    expect((repeat.body as { targetId: string }).targetId).toBe(firstId);

    // Canonicalize UUID partId for chat; leave mail and base unchanged.
    const chatPart = crypto.randomUUID();
    const chatRef = parseResourceRef(
      { sourceModule: 'chat', resourceType: 'channel', resourceId: crypto.randomUUID(), partType: 'message', partId: chatPart.toUpperCase() },
      '/source',
      'req-chat',
    );
    expect(chatRef.ok && chatRef.value.partId).toBe(chatPart);
    const mailPart = crypto.randomUUID().toUpperCase();
    const mailRef = parseResourceRef(
      { sourceModule: 'mail', resourceType: 'thread', resourceId: 'thr-1', partType: 'message', partId: mailPart },
      '/source',
      'req-mail',
    );
    expect(mailRef.ok && mailRef.value.partId).toBe(mailPart);
    const basePart = crypto.randomUUID().toUpperCase();
    const baseRef = parseResourceRef(
      { sourceModule: 'base', resourceType: 'table', resourceId: 'tbl-1', partType: 'record', partId: basePart },
      '/source',
      'req-base',
    );
    expect(baseRef.ok && baseRef.value.partId).toBe(basePart);
  });
});
