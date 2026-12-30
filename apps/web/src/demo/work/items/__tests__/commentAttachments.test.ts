import { describe, expect, test } from 'bun:test';
import { DemoStore } from '../../../store';
import { createItemsFetch, itemBody, seedProject } from './harness';

function seedBlob(
  store: DemoStore,
  orgId: string,
  ownerUserId: string,
  status: 'pending' | 'ready',
): string {
  const id = Bun.randomUUIDv7();
  const now = Date.now();
  store.chat.blobs.set(id, {
    id,
    orgId,
    ownerUserId,
    filename: 'note.txt',
    contentType: 'text/plain',
    sizeBytes: 5,
    sha256: '00'.repeat(32),
    status,
    storageKey: status === 'ready' ? `blobs/${orgId}/${id}/1` : null,
    expiresAtMs: now + 60_000,
    uploadedAtMs: status === 'ready' ? now : null,
    detectedType: null,
    uploadKind: 'single',
    stagedBytes: null,
    finalBytes: null,
    finalBlob: null,
  });
  return id;
}

describe('work comment attachments (demo)', () => {
  test('accepts own ready blobs and returns 404 for others, foreign, pending, or missing blobs', async () => {
    const store = new DemoStore();
    const fetch = createItemsFetch(store);
    const fixtures = store.contractFixtures();
    const make = async (orgId: string | undefined, role: 'owner' | 'member') => {
      const user = await fixtures.createUser({ orgId, role });
      const token = `session-${user.userId}`;
      store.createSession(token, user.userId, user.orgId);
      return { ...user, cookie: `achilles_session=${token}` };
    };
    const owner = await make(undefined, 'owner');
    const member = await make(owner.orgId, 'member');
    const outsider = await make(undefined, 'owner');
    const project = seedProject(store, owner.orgId, {
      leadId: owner.userId,
      visibility: 'company',
    });
    const projectId = project.id;

    const post = async (
      cookie: string,
      path: string,
      body: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(path, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'Idempotency-Key': `key-${crypto.randomUUID()}`,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const item = await post(
      owner.cookie,
      '/v1/work-items',
      itemBody(owner.userId, { projectId }),
    );
    expect(item.status).toBe(201);
    const itemId = item.body.id as string;

    const ownBlob = seedBlob(store, owner.orgId, member.userId, 'ready');
    const otherBlob = seedBlob(store, owner.orgId, owner.userId, 'ready');
    const foreignBlob = seedBlob(store, outsider.orgId, outsider.userId, 'ready');
    const pendingBlob = seedBlob(store, owner.orgId, member.userId, 'pending');
    const missingBlob = Bun.randomUUIDv7();

    const okRes = await post(member.cookie, `/v1/work-items/${itemId}/comments`, {
      body: 'With attachment',
      attachmentIds: [ownBlob],
    });
    expect(okRes.status).toBe(201);

    for (const badId of [otherBlob, foreignBlob, pendingBlob, missingBlob]) {
      const res = await post(member.cookie, `/v1/work-items/${itemId}/comments`, {
        body: 'Should fail',
        attachmentIds: [badId],
      });
      expect(res.status).toBe(404);
      expect((res.body.error as { code: string }).code).toBe('not_found');
    }

    // Replaying a comment with an attachment after the blob is removed returns 404.
    const replayKey = `replay-${crypto.randomUUID()}`;
    const replayBody = { body: 'Replay attachment', attachmentIds: [ownBlob] };
    const postKeyed = async () => {
      const res = await fetch(`/v1/work-items/${itemId}/comments`, {
        method: 'POST',
        headers: {
          cookie: member.cookie,
          'content-type': 'application/json',
          'Idempotency-Key': replayKey,
        },
        body: JSON.stringify(replayBody),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const firstReplay = await postKeyed();
    expect(firstReplay.status).toBe(201);
    store.chat.blobs.delete(ownBlob);
    const secondReplay = await postKeyed();
    expect(secondReplay.status).toBe(404);
    expect((secondReplay.body.error as { code: string }).code).toBe('not_found');
    // Pending own blob checks status after reply and archive validation.
    const badReply = await post(member.cookie, `/v1/work-items/${itemId}/comments`, {
      body: 'Bad reply',
      replyToId: 'abc',
      attachmentIds: [pendingBlob],
    });
    expect(badReply.status).toBe(400);
    expect((badReply.body.error as { code: string }).code).toBe('invalid_request');

    const archivedRes = await fetch(`/v1/work-items/${itemId}`, {
      method: 'PATCH',
      headers: {
        cookie: owner.cookie,
        'content-type': 'application/json',
        'Idempotency-Key': `arch-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ expectedVersion: 1, changes: { isArchived: true } }),
    });
    expect(archivedRes.status).toBe(200);
    const onArchived = await post(member.cookie, `/v1/work-items/${itemId}/comments`, {
      body: 'On archived',
      attachmentIds: [pendingBlob],
    });
    expect(onArchived.status).toBe(409);
    expect((onArchived.body.error as { code: string }).code).toBe('conflict');
  });
});
