// Review parity for meeting recordings: server guard order (404 before host on non-calls,
// host before conflict on calls), token-authoritative disposition, duplicate finish guard.
import { describe, expect, it } from 'bun:test';
import { finalizeRecordingToReady } from '../handlers/meetingRecordings';
import { createRecordingContractHook } from '../recordingContractHook';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const store = new DemoStore();
  const fetchFn = createDemoFetchWithStore(store, { browserSession: false });
  const fixtures = store.contractFixtures();
  let orgPromise: Promise<string> | null = null;
  const orgId = () => (orgPromise ??= fixtures.createOrg('Parity Org'));

  async function person(): Promise<Person> {
    const id = await orgId();
    const { userId } = await fixtures.createUser({ orgId: id });
    const token = `session-${userId}`;
    store.createSession(token, userId, id);
    return { userId, orgId: id, cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return fetchFn(path, {
      method,
      headers: { cookie: who.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function liveMeeting(host: Person, peerIds: string[]): Promise<string> {
    const res = await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Sync', participantIds: peerIds });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    expect((await call(host, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(200);
    return id;
  }

  async function startOk(host: Person, meetingId: string): Promise<{ id: string }> {
    const res = await call(host, 'POST', `/v1/meetings/${meetingId}/recordings`, {});
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string };
  }

  async function stopOk(host: Person, meetingId: string, recordingId: string): Promise<void> {
    expect((await call(host, 'POST', `/v1/meetings/${meetingId}/recordings/${recordingId}/stop`, {})).status).toBe(200);
  }

  async function callMeetingId(host: Person, peer: Person): Promise<string> {
    const room = await call(host, 'POST', '/v1/conversations', { kind: 'channel', name: 'Launch', memberIds: [peer.userId] });
    expect(room.status).toBe(201);
    const conversationId = ((await room.json()) as { id: string }).id;
    const res = await call(host, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() });
    expect([200, 201]).toContain(res.status);
    return ((await res.json()) as { meetingId: string }).meetingId;
  }

  return { store, fetchFn, person, call, liveMeeting, startOk, stopOk, callMeetingId };
}

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('stop/delete guard order (server parity)', () => {
  it('non-host with unknown or cross-meeting id on a non-call gets 404; with a real id gets 403', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const meetingId = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, meetingId);
    const unknown = crypto.randomUUID();

    const stopUnknown = await t.call(peer, 'POST', `/v1/meetings/${meetingId}/recordings/${unknown}/stop`, {});
    expect(stopUnknown.status).toBe(404);
    expect(await codeOf(stopUnknown)).toBe('not_found');

    const deleteUnknown = await t.call(peer, 'DELETE', `/v1/meetings/${meetingId}/recordings/${unknown}`);
    expect(deleteUnknown.status).toBe(404);
    expect(await codeOf(deleteUnknown)).toBe('not_found');

    const stopReal = await t.call(peer, 'POST', `/v1/meetings/${meetingId}/recordings/${started.id}/stop`, {});
    expect(stopReal.status).toBe(403);
    expect(await codeOf(stopReal)).toBe('permission_denied');

    const deleteReal = await t.call(peer, 'DELETE', `/v1/meetings/${meetingId}/recordings/${started.id}`);
    expect(deleteReal.status).toBe(403);
    expect(await codeOf(deleteReal)).toBe('permission_denied');

    // Cross-meeting: the real id addressed under another meeting is still a 404 for a non-host.
    await t.stopOk(host, meetingId, started.id);
    finalizeRecordingToReady(t.store, started.id);
    const otherId = await t.liveMeeting(host, [peer.userId]);
    const stopCross = await t.call(peer, 'POST', `/v1/meetings/${otherId}/recordings/${started.id}/stop`, {});
    expect(stopCross.status).toBe(404);
    expect(await codeOf(stopCross)).toBe('not_found');
    const deleteCross = await t.call(peer, 'DELETE', `/v1/meetings/${otherId}/recordings/${started.id}`);
    expect(deleteCross.status).toBe(404);
    expect(await codeOf(deleteCross)).toBe('not_found');
  });

  it('on a call, non-host gets 403 and host gets 409 for stop and delete', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const callId = await t.callMeetingId(host, peer);
    const randomId = crypto.randomUUID();

    for (const [method, suffix] of [
      ['POST', '/stop'],
      ['DELETE', ''],
    ] as const) {
      const path = `/v1/meetings/${callId}/recordings/${randomId}${suffix}`;
      const peerRes = await t.call(peer, method, path, method === 'POST' ? {} : undefined);
      expect(peerRes.status).toBe(403);
      expect(await codeOf(peerRes)).toBe('permission_denied');
      const hostRes = await t.call(host, method, path, method === 'POST' ? {} : undefined);
      expect(hostRes.status).toBe(409);
      expect(await codeOf(hostRes)).toBe('conflict');
    }
  });
});

describe('download disposition is token-authoritative', () => {
  function tamperInline(url: string): string {
    const parsed = new URL(url);
    parsed.searchParams.set('response-content-disposition', 'inline; filename="tampered.mp4"');
    return parsed.toString();
  }

  it('tampering inline onto an attachment recording download still serves attachment', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const meetingId = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, meetingId);
    await t.stopOk(host, meetingId, started.id);
    finalizeRecordingToReady(t.store, started.id);

    const issued = await t.call(host, 'GET', `/v1/meetings/${meetingId}/recordings/${started.id}/download?disposition=attachment`);
    expect(issued.status).toBe(200);
    const { download } = (await issued.json()) as { download: { url: string } };
    expect(new URL(download.url).searchParams.get('response-content-disposition') ?? '').toMatch(/^attachment/);

    const plain = await t.fetchFn(download.url);
    expect(plain.headers.get('Content-Disposition')?.startsWith('attachment;')).toBe(true);
    await plain.arrayBuffer();

    const tampered = await t.fetchFn(tamperInline(download.url));
    expect(tampered.status).toBe(200);
    expect(tampered.headers.get('Content-Disposition')?.startsWith('attachment;')).toBe(true);
    await tampered.arrayBuffer();
  });

  it('tampering inline onto a general blob download still serves attachment', async () => {
    const t = setup();
    const host = await t.person();
    const bytes = new TextEncoder().encode('hello general blob');
    const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const createdRes = await t.call(host, 'POST', '/v1/blobs', {
      filename: 'note.txt',
      contentType: 'text/plain',
      sizeBytes: bytes.byteLength,
      sha256,
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      blob: { id: string };
      upload: { url: string; headers: Array<{ name: string; value: string }> };
    };
    const headers: Record<string, string> = {};
    for (const h of created.upload.headers) headers[h.name] = h.value;
    expect((await t.fetchFn(created.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
    expect((await t.call(host, 'POST', `/v1/blobs/${created.blob.id}/complete`)).status).toBe(200);

    const issued = await t.call(host, 'GET', `/v1/blobs/${created.blob.id}/download`);
    expect(issued.status).toBe(200);
    const issuedRows = t.store.auditLogs.filter(
      (row) => row.action === 'blob.download_issued' && row.objectId === created.blob.id
    );
    expect(issuedRows).toHaveLength(1);
    expect(issuedRows[0]?.actorId).toBe(host.userId);
    const { download } = (await issued.json()) as { download: { url: string } };

    const plain = await t.fetchFn(download.url);
    expect(plain.headers.get('Content-Disposition')?.startsWith('attachment;')).toBe(true);
    expect(new Uint8Array(await plain.arrayBuffer())).toEqual(bytes);

    const tampered = await t.fetchFn(tamperInline(download.url));
    expect(tampered.status).toBe(200);
    expect(tampered.headers.get('Content-Disposition')?.startsWith('attachment;')).toBe(true);
    expect(new Uint8Array(await tampered.arrayBuffer())).toEqual(bytes);
  });
});

describe('duplicate finishRecording guard', () => {
  function mp4(size: number): Uint8Array {
    const bytes = new Uint8Array(size);
    bytes.set(new TextEncoder().encode('ftyp'), 4);
    bytes.set(new TextEncoder().encode('isom'), 8);
    return bytes;
  }

  it('a concurrent duplicate creates no orphan blob and the first bytes win', async () => {
    const t = setup();
    const hook = createRecordingContractHook(t.store);
    const host = await t.person();
    const peer = await t.person();
    const meetingId = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, meetingId);
    await t.stopOk(host, meetingId, started.id);

    const blobsBefore = new Set(t.store.chat.blobs.keys());
    const first = mp4(256);
    await Promise.all([
      hook.finishRecording({ orgId: host.orgId, recordingId: started.id, roomName: 'room', bytes: first }),
      hook.finishRecording({ orgId: host.orgId, recordingId: started.id, roomName: 'room', bytes: mp4(64) }),
    ]);
    await sleep(200);

    const record = t.store.meetings.findRecording(meetingId, started.id)!;
    expect(record.status).toBe('ready');
    expect(record.sizeBytes).toBe(first.byteLength);
    const newBlobs = [...t.store.chat.blobs.keys()].filter((id) => !blobsBefore.has(id));
    expect(newBlobs).toHaveLength(1);
    expect(record.blobId).toBe(newBlobs[0]);
    expect(t.store.chat.blobs.get(newBlobs[0])?.finalBytes).toEqual(first);
  });
});

describe('recording answer flags', () => {
  const flags = (isDeletable: boolean) => ({
    isDeletable,
    isDelayed: false,
    expectedReadyAt: null,
    hasMissingPeople: false,
    hasMissingPictures: false,
  });

  it('says on every answer and frame whether it may be deleted, and delete refuses the rest', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const meetingId = await t.liveMeeting(host, [peer.userId]);
    const changed: unknown[] = [];
    t.store.eventBus.subscribeUser(host.orgId, host.userId, (frame) => {
      if (frame.type === 'event' && frame.event.type === 'meeting.recording_changed') {
        changed.push((frame.event.data as { isDeletable?: unknown }).isDeletable);
      }
    });
    const base = `/v1/meetings/${meetingId}/recordings`;
    const listed = async () => ((await (await t.call(host, 'GET', base)).json()) as { data: unknown[] }).data[0];

    const started = await t.startOk(host, meetingId);
    expect(started).toMatchObject(flags(false));
    const stopped = await t.call(host, 'POST', `${base}/${started.id}/stop`, {});
    expect(await stopped.json()).toMatchObject(flags(false));

    const record = t.store.meetings.findRecording(meetingId, started.id)!;
    for (const status of ['starting', 'recording', 'stopping', 'processing'] as const) {
      record.status = status;
      expect(await listed()).toMatchObject(flags(false));
      const refused = await t.call(host, 'DELETE', `${base}/${started.id}`);
      expect(refused.status).toBe(409);
      expect(await codeOf(refused)).toBe('conflict');
    }

    finalizeRecordingToReady(t.store, started.id);
    expect(await listed()).toMatchObject(flags(true));
    const download = await t.call(host, 'GET', `${base}/${started.id}/download`);
    expect(((await download.json()) as { recording: unknown }).recording).toMatchObject(flags(true));
    expect(changed).toEqual([false, false, true]);

    record.status = 'failed';
    expect(await listed()).toMatchObject(flags(true));
    expect((await t.call(host, 'DELETE', `${base}/${started.id}`)).status).toBe(204);
  });
});
