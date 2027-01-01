// Demo-door meeting recordings: the five routes, their guard order, Range downloads, the seeded
// sample, realtime frames, and the simulated stage's recording flag.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import { finalizeRecordingToReady, SAMPLE_RECORDING_SIZE_BYTES } from '../handlers/meetingRecordings';
import { createFixtureRosterSource, createStoreRosterSource } from '../media/rosterSource';
import { createSimulatedAdapter } from '../media/simulatedSession';
import { createRecordingContractHook } from '../recordingContractHook';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const SEED_MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01';
const ALEX_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const CHRIS_ID = 'cfee272a-fb45-51e4-ae97-94771712ebae';
const JORDAN_ID = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const MAYA_ID = '784de967-6af3-5f40-9bb5-287dd2f528e8';
const sampleBytes = readFileSync(fileURLToPath(new URL('../fixtures/sample-recording.mp4', import.meta.url)));

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

interface Received {
  type: string;
  data: Record<string, unknown>;
}

interface RecordingBody {
  id: string;
  meetingId: string;
  sessionNumber: number;
  status: string;
  startedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  contentType: string;
  createdAt: string;
  updatedAt: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(browserSession = false) {
  const store = new DemoStore();
  const fetchFn = createDemoFetchWithStore(store, { browserSession });
  const fixtures = store.contractFixtures();
  let orgPromise: Promise<string> | null = null;
  const orgId = () => (orgPromise ??= fixtures.createOrg('Recording Org'));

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

  function listen(who: Person): Received[] {
    const received: Received[] = [];
    store.eventBus.subscribeUser(who.orgId, who.userId, (frame) => {
      if (frame.type === 'event') {
        received.push({ type: frame.event.type, data: frame.event.data as Record<string, unknown> });
      }
    });
    return received;
  }

  const framesOf = (received: Received[], type: string) => received.filter((r) => r.type === type);

  async function createMeeting(host: Person, peerIds: string[], body: Record<string, unknown> = {}): Promise<string> {
    const res = await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Sync', participantIds: peerIds, ...body });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function liveMeeting(host: Person, peerIds: string[], body: Record<string, unknown> = {}): Promise<string> {
    const id = await createMeeting(host, peerIds, body);
    expect((await call(host, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(200);
    return id;
  }

  async function startOk(host: Person, meetingId: string): Promise<RecordingBody> {
    const res = await call(host, 'POST', `/v1/meetings/${meetingId}/recordings`, {});
    expect(res.status).toBe(201);
    return (await res.json()) as RecordingBody;
  }

  async function stopOk(host: Person, meetingId: string, recordingId: string): Promise<RecordingBody> {
    const res = await call(host, 'POST', `/v1/meetings/${meetingId}/recordings/${recordingId}/stop`, {});
    expect(res.status).toBe(200);
    return (await res.json()) as RecordingBody;
  }

  async function channelId(host: Person, peer: Person): Promise<string> {
    const room = await call(host, 'POST', '/v1/conversations', { kind: 'channel', name: 'Launch', memberIds: [peer.userId] });
    expect(room.status).toBe(201);
    return ((await room.json()) as { id: string }).id;
  }

  async function callMeetingId(host: Person, peer: Person): Promise<string> {
    const conversationId = await channelId(host, peer);
    const res = await call(host, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() });
    expect([200, 201]).toContain(res.status);
    return ((await res.json()) as { meetingId: string }).meetingId;
  }

  async function readyRecording(host: Person, meetingId: string): Promise<RecordingBody> {
    const started = await startOk(host, meetingId);
    await stopOk(host, meetingId, started.id);
    finalizeRecordingToReady(store, started.id);
    return store.meetings.findRecording(meetingId, started.id)! as unknown as RecordingBody;
  }

  return { store, fetchFn, fixtures, orgId, person, call, listen, framesOf, createMeeting, liveMeeting, startOk, stopOk, channelId, callMeetingId, readyRecording };
}

describe('sample recording fixture and seed', () => {
  it('is a small MP4 under 100 KiB with an ftyp box', () => {
    expect(sampleBytes.byteLength).toBeLessThan(102_400);
    expect(sampleBytes.byteLength).toBe(SAMPLE_RECORDING_SIZE_BYTES);
    expect(String.fromCharCode(...sampleBytes.subarray(4, 8))).toBe('ftyp');
  });

  it('seeds one ready session-1 recording readable by the fixture roster only', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { browserSession: true });
    expect(store.meetings.orgUsedRecordingBytes(orgFixture.id)).toBe(SAMPLE_RECORDING_SIZE_BYTES);

    for (const userId of [ALEX_ID, CHRIS_ID, JORDAN_ID]) {
      fetchFn.setActingUser(userId);
      const res = await fetchFn(`/v1/meetings/${SEED_MEETING_ID}/recordings`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: RecordingBody[]; nextCursor: string | null };
      expect(body.nextCursor).toBeNull();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        meetingId: SEED_MEETING_ID,
        sessionNumber: 1,
        status: 'ready',
        startedBy: ALEX_ID,
        endReason: 'host_stopped',
        durationSeconds: 6,
        sizeBytes: SAMPLE_RECORDING_SIZE_BYTES,
        contentType: 'video/mp4',
      });
    }

    const seeded = store.meetings.recordingsForMeeting(SEED_MEETING_ID)[0];
    const blob = store.chat.blobs.get(seeded.blobId!)!;
    expect(blob).toMatchObject({ status: 'ready', contentType: 'video/mp4', sizeBytes: SAMPLE_RECORDING_SIZE_BYTES });
    expect(blob.sourceUrl?.startsWith('file://')).toBe(true);
    // Server-owned blob: even the host who started the recording cannot use the general blob routes.
    expect(blob.ownerUserId).toBe('');
    fetchFn.setActingUser(ALEX_ID);
    const direct = await fetchFn(`/v1/blobs/${blob.id}`);
    expect(direct.status).toBe(403);
    expect(((await direct.json()) as { error: { code: string } }).error.code).toBe('permission_denied');

    fetchFn.setActingUser(MAYA_ID);
    expect((await fetchFn(`/v1/meetings/${SEED_MEETING_ID}/recordings`)).status).toBe(404);
  });
});

describe('POST recordings guard order', () => {
  it('answers 401 unauthenticated, 400 malformed id, 400 unknown field, 415 wrong type, 413 oversized', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);

    const noAuth = await t.fetchFn(`/v1/meetings/${id}/recordings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noAuth.status).toBe(401);
    expect(((await noAuth.json()) as { error: { code: string } }).error.code).toBe('unauthenticated');

    const badId = await t.call(host, 'POST', '/v1/meetings/not-a-uuid/recordings', {});
    expect(badId.status).toBe(400);
    expect(((await badId.json()) as { error: { code: string } }).error.code).toBe('invalid_request');

    const unknownField = await t.call(host, 'POST', `/v1/meetings/${id}/recordings`, { nope: 1 });
    expect(unknownField.status).toBe(400);

    const wrongType = await t.fetchFn(`/v1/meetings/${id}/recordings`, {
      method: 'POST',
      headers: { cookie: host.cookie, 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(wrongType.status).toBe(415);
    expect(((await wrongType.json()) as { error: { code: string } }).error.code).toBe('unsupported_media_type');

    const oversized = await t.fetchFn(`/v1/meetings/${id}/recordings`, {
      method: 'POST',
      headers: { cookie: host.cookie, 'content-type': 'application/json' },
      body: 'x'.repeat(70 * 1024),
    });
    expect(oversized.status).toBe(413);
    expect(((await oversized.json()) as { error: { code: string } }).error.code).toBe('payload_too_large');
  });

  it('orders recording body checks: content type first, then the 64 KiB cap, then JSON shape', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);

    // Over the shared 16 KiB cap but under this route's 64 KiB cap: shape errors win over size.
    const padBody = JSON.stringify({ pad: 'x'.repeat(20 * 1024) });
    expect(new TextEncoder().encode(padBody).length).toBeGreaterThan(16 * 1024);
    const unknown20k = await t.fetchFn(`/v1/meetings/${id}/recordings`, {
      method: 'POST',
      headers: { cookie: host.cookie, 'content-type': 'application/json' },
      body: padBody,
    });
    expect(unknown20k.status).toBe(400);
    expect(((await unknown20k.json()) as { error: { code: string } }).error.code).toBe('invalid_request');

    const wrongType70k = await t.fetchFn(`/v1/meetings/${id}/recordings`, {
      method: 'POST',
      headers: { cookie: host.cookie, 'content-type': 'text/plain' },
      body: 'x'.repeat(70 * 1024),
    });
    expect(wrongType70k.status).toBe(415);
    expect(((await wrongType70k.json()) as { error: { code: string } }).error.code).toBe('unsupported_media_type');

    const json70k = await t.fetchFn(`/v1/meetings/${id}/recordings`, {
      method: 'POST',
      headers: { cookie: host.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
    });
    expect(json70k.status).toBe(413);
    expect(((await json70k.json()) as { error: { code: string } }).error.code).toBe('payload_too_large');
  });

  it('answers 404 for a non-participant and 403 for a non-host participant', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const outsider = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);

    const notParticipant = await t.call(outsider, 'POST', `/v1/meetings/${id}/recordings`, {});
    expect(notParticipant.status).toBe(404);
    expect(((await notParticipant.json()) as { error: { code: string } }).error.code).toBe('not_found');

    const nonHost = await t.call(peer, 'POST', `/v1/meetings/${id}/recordings`, {});
    expect(nonHost.status).toBe(403);
    expect(((await nonHost.json()) as { error: { code: string } }).error.code).toBe('permission_denied');
  });

  it('answers 409 conflict on a call, meeting_ended on an ended meeting, meeting_not_live when idle', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();

    const callId = await t.callMeetingId(host, peer);
    const onCall = await t.call(host, 'POST', `/v1/meetings/${callId}/recordings`, {});
    expect(onCall.status).toBe(409);
    expect(((await onCall.json()) as { error: { code: string } }).error.code).toBe('conflict');

    const endedId = await t.createMeeting(host, [peer.userId]);
    expect((await t.call(host, 'POST', `/v1/meetings/${endedId}/end`, {})).status).toBe(200);
    const onEnded = await t.call(host, 'POST', `/v1/meetings/${endedId}/recordings`, {});
    expect(onEnded.status).toBe(409);
    expect(((await onEnded.json()) as { error: { code: string } }).error.code).toBe('meeting_ended');

    const idleId = await t.createMeeting(host, [peer.userId], { kind: 'scheduled' });
    const onIdle = await t.call(host, 'POST', `/v1/meetings/${idleId}/recordings`, {});
    expect(onIdle.status).toBe(409);
    const idleBody = (await onIdle.json()) as { error: { code: string; message: string } };
    expect(idleBody.error.code).toBe('meeting_not_live');
    expect(idleBody.error.message).toBe('This meeting is not running. Join it to start recording.');
  });

  it('creates a recording, audits it against the recording id, then refuses a second and a busy second meeting', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const peer2 = await t.person();
    const first = await t.liveMeeting(host, [peer.userId]);
    const second = await t.liveMeeting(host, [peer2.userId]);

    const created = await t.startOk(host, first);
    expect(created).toMatchObject({
      meetingId: first,
      sessionNumber: 1,
      status: 'recording',
      startedBy: host.userId,
      endedAt: null,
      endReason: null,
      durationSeconds: null,
      sizeBytes: null,
      contentType: 'video/mp4',
    });
    expect(await t.fixtures.auditActions(host.orgId)).toContain('meeting.recording_started');
    const startedAudits = (await t.fixtures.auditRows(host.orgId)).filter((r) => r.action === 'meeting.recording_started');
    expect(startedAudits).toEqual([
      expect.objectContaining({ objectType: 'meeting_recording', objectId: created.id }),
    ]);

    const again = await t.call(host, 'POST', `/v1/meetings/${first}/recordings`, {});
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('recording_already_active');

    const busy = await t.call(host, 'POST', `/v1/meetings/${second}/recordings`, {});
    expect(busy.status).toBe(503);
    expect(busy.headers.get('Retry-After')).toBe('60');
    const busyBody = (await busy.json()) as { error: { code: string; message: string } };
    expect(busyBody.error.code).toBe('recording_busy');
    expect(busyBody.error.message).toBe(RECORDING_BUSY_MESSAGE);
  });

  it('refuses with recording_storage_limit_reached when the org quota is spent', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    t.store.meetings.orgRecordingQuotaBytes = 0;
    const res = await t.call(host, 'POST', `/v1/meetings/${id}/recordings`, {});
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('recording_storage_limit_reached');
  });
});

const RECORDING_BUSY_MESSAGE = 'Another meeting is being recorded right now. Try again in a few minutes.';

describe('stop and finalize', () => {
  it('stops once with an audit row, is idempotent while stopping, then finalizes to ready', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);

    const stopped = await t.stopOk(host, id, started.id);
    expect(stopped).toMatchObject({ id: started.id, status: 'stopping', endReason: 'host_stopped' });

    const again = await t.stopOk(host, id, started.id);
    expect(again.status).toBe('stopping');
    const audits = await t.fixtures.auditActions(host.orgId);
    expect(audits.filter((a) => a === 'meeting.recording_stopped')).toHaveLength(1);
    const stoppedAudits = (await t.fixtures.auditRows(host.orgId)).filter((r) => r.action === 'meeting.recording_stopped');
    expect(stoppedAudits).toEqual([
      expect.objectContaining({ objectType: 'meeting_recording', objectId: started.id }),
    ]);

    const finalized = finalizeRecordingToReady(t.store, started.id);
    expect(finalized?.status).toBe('ready');
    expect(finalized?.sizeBytes).toBe(SAMPLE_RECORDING_SIZE_BYTES);
    expect(finalized?.blobId).toBeTruthy();
    expect(t.store.chat.blobs.get(finalized!.blobId!)?.status).toBe('ready');
    expect(t.store.chat.blobs.get(finalized!.blobId!)?.ownerUserId).toBe('');
    expect((await t.call(host, 'GET', `/v1/blobs/${finalized!.blobId}`)).status).toBe(403);

    const listRes = await t.call(host, 'GET', `/v1/meetings/${id}/recordings`);
    expect(((await listRes.json()) as { data: RecordingBody[] }).data[0].status).toBe('ready');
  });

  it('guards stop: 400 malformed, 404 missing or wrong meeting, 403 non-host, 409 when not active', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const peer2 = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const otherId = await t.liveMeeting(host, [peer2.userId]);
    const started = await t.startOk(host, id);

    const malformed = await t.call(host, 'POST', `/v1/meetings/${id}/recordings/nope/stop`, {});
    expect(malformed.status).toBe(400);

    for (const bothBad of [
      await t.call(host, 'POST', '/v1/meetings/nope/recordings/alsono/stop', {}),
      await t.call(host, 'GET', '/v1/meetings/nope/recordings/alsono/download'),
      await t.call(host, 'DELETE', '/v1/meetings/nope/recordings/alsono'),
    ]) {
      expect(bothBad.status).toBe(400);
      const bothBadBody = (await bothBad.json()) as {
        error: { code: string; errors?: Array<{ field: string }> };
      };
      expect(bothBadBody.error.code).toBe('invalid_request');
      expect(bothBadBody.error.errors?.map((e) => e.field)).toEqual(['id', 'recordingId']);
    }

    const missing = await t.call(host, 'POST', `/v1/meetings/${id}/recordings/${crypto.randomUUID()}/stop`, {});
    expect(missing.status).toBe(404);

    const wrongMeeting = await t.call(host, 'POST', `/v1/meetings/${otherId}/recordings/${started.id}/stop`, {});
    expect(wrongMeeting.status).toBe(404);

    const nonHost = await t.call(peer, 'POST', `/v1/meetings/${id}/recordings/${started.id}/stop`, {});
    expect(nonHost.status).toBe(403);

    await t.stopOk(host, id, started.id);
    finalizeRecordingToReady(t.store, started.id);
    const notActive = await t.call(host, 'POST', `/v1/meetings/${id}/recordings/${started.id}/stop`, {});
    expect(notActive.status).toBe(409);
    expect(((await notActive.json()) as { error: { code: string } }).error.code).toBe('recording_not_active');

    const second = await t.startOk(host, id);
    t.store.meetings.findRecording(id, second.id)!.status = 'processing';
    const processing = await t.call(host, 'POST', `/v1/meetings/${id}/recordings/${second.id}/stop`, {});
    expect(processing.status).toBe(409);
    expect(((await processing.json()) as { error: { code: string } }).error.code).toBe('recording_not_active');
  });

  it('orders stop and delete guards on a call before the recording lookup: 403 non-host, 409 host', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const callId = await t.callMeetingId(host, peer);
    const randomId = crypto.randomUUID();

    for (const [method, suffix] of [
      ['POST', 'stop'],
      ['DELETE', ''],
    ] as const) {
      const hostRes = await t.call(host, method, `/v1/meetings/${callId}/recordings/${randomId}${suffix ? `/${suffix}` : ''}`, method === 'POST' ? {} : undefined);
      expect(hostRes.status).toBe(409);
      expect(((await hostRes.json()) as { error: { code: string } }).error.code).toBe('conflict');

      const peerRes = await t.call(peer, method, `/v1/meetings/${callId}/recordings/${randomId}${suffix ? `/${suffix}` : ''}`, method === 'POST' ? {} : undefined);
      expect(peerRes.status).toBe(403);
      expect(((await peerRes.json()) as { error: { code: string } }).error.code).toBe('permission_denied');
    }

    // Start on the call: non-host participant 403, non-participant 404, host 409.
    const outsider = await t.person();
    expect((await t.call(outsider, 'POST', `/v1/meetings/${callId}/recordings`, {})).status).toBe(404);
    expect((await t.call(peer, 'POST', `/v1/meetings/${callId}/recordings`, {})).status).toBe(403);
    expect((await t.call(host, 'POST', `/v1/meetings/${callId}/recordings`, {})).status).toBe(409);
  });

  it('progresses in a browser session: starting to recording, stopping to processing to ready', async () => {
    const t = setup(true);
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const hostFrames = t.listen(host);
    const started = await t.startOk(host, id);
    expect(started.status).toBe('starting');

    await sleep(750);
    expect(t.store.meetings.findRecording(id, started.id)?.status).toBe('recording');

    await t.stopOk(host, id, started.id);
    await sleep(550);
    const processing = t.store.meetings.findRecording(id, started.id)!;
    expect(processing.status).toBe('processing');
    expect(processing.endedAt).not.toBeNull();
    expect(processing.sizeBytes).toBe(SAMPLE_RECORDING_SIZE_BYTES);

    await sleep(900);
    const ready = t.store.meetings.findRecording(id, started.id)!;
    expect(ready.status).toBe('ready');
    expect(ready.blobId).toBeTruthy();
    const readyFrames = t.framesOf(hostFrames, 'meeting.recording_ready');
    expect(readyFrames).toHaveLength(1);
    expect(readyFrames[0].data).toMatchObject({ meetingId: id });
    expect((readyFrames[0].data.recording as RecordingBody).status).toBe('ready');
  });
});

describe('GET recordings list', () => {
  it('pages newest first with an opaque cursor and validates limit and cursor', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push((await t.readyRecording(host, id)).id);

    const page1Res = await t.call(host, 'GET', `/v1/meetings/${id}/recordings?limit=2`);
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { data: RecordingBody[]; nextCursor: string | null };
    expect(page1.data.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await t.call(host, 'GET', `/v1/meetings/${id}/recordings?limit=2&cursor=${page1.nextCursor}`);
    const page2 = (await page2Res.json()) as { data: RecordingBody[]; nextCursor: string | null };
    expect(page2.data.map((r) => r.id)).toEqual([ids[0]]);
    expect(page2.nextCursor).toBeNull();

    for (const bad of ['limit=0', 'limit=-1', 'limit=abc', 'cursor=garbage']) {
      const res = await t.call(host, 'GET', `/v1/meetings/${id}/recordings?${bad}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_request');
    }

    const clampedRes = await t.call(host, 'GET', `/v1/meetings/${id}/recordings?limit=101`);
    expect(clampedRes.status).toBe(200);
    const clamped = (await clampedRes.json()) as { data: RecordingBody[]; nextCursor: string | null };
    expect(clamped.data.map((r) => r.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect(clamped.nextCursor).toBeNull();
    expect((await t.call(host, 'GET', '/v1/meetings/not-a-uuid/recordings')).status).toBe(400);
  });

  it('hides unreadable sessions: rejected and session-less participants get an empty page and 404 download', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ready = await t.readyRecording(host, id);
    const meeting = t.store.meetings.meetings.get(id)!;
    const peerRow = meeting.participants.find((p) => p.userId === peer.userId)!;

    peerRow.sessions.delete(1);
    const unreadable = await t.call(peer, 'GET', `/v1/meetings/${id}/recordings`);
    expect(unreadable.status).toBe(200);
    expect(await unreadable.json()).toEqual({ data: [], nextCursor: null });
    expect((await t.call(peer, 'GET', `/v1/meetings/${id}/recordings/${ready.id}/download`)).status).toBe(404);
    // The host reads every session.
    expect(((await (await t.call(host, 'GET', `/v1/meetings/${id}/recordings`)).json()) as { data: unknown[] }).data).toHaveLength(1);

    peerRow.sessions.set(1, Date.now());
    peerRow.admissionState = 'rejected';
    const rejected = await t.call(peer, 'GET', `/v1/meetings/${id}/recordings`);
    expect(await rejected.json()).toEqual({ data: [], nextCursor: null });
    expect((await t.call(peer, 'GET', `/v1/meetings/${id}/recordings/${ready.id}/download`)).status).toBe(404);
  });

  it('answers 409 conflict for list and download on a call', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.callMeetingId(host, peer);
    expect((await t.call(host, 'GET', `/v1/meetings/${id}/recordings`)).status).toBe(409);
    const download = await t.call(host, 'GET', `/v1/meetings/${id}/recordings/${crypto.randomUUID()}/download`);
    expect(download.status).toBe(409);
    expect(((await download.json()) as { error: { code: string } }).error.code).toBe('conflict');
  });
});

describe('GET recording download and ranged blob fetch', () => {
  async function downloadUrl(t: ReturnType<typeof setup>, host: Person, meetingId: string, recordingId: string, disposition?: string) {
    const suffix = disposition === undefined ? '' : `?disposition=${disposition}`;
    const res = await t.call(host, 'GET', `/v1/meetings/${meetingId}/recordings/${recordingId}/download${suffix}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as {
      recording: RecordingBody;
      download: { method: string; url: string; expiresAt: string };
    };
    return { body, token: new URL(body.download.url).searchParams.get('token')! };
  }

  it('issues an inline token by default, audits it, and serves the exact sample bytes', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ready = await t.readyRecording(host, id);
    const { body, token } = await downloadUrl(t, host, id, ready.id);
    expect(body.recording.id).toBe(ready.id);
    expect(body.download.method).toBe('GET');
    expect(body.download.url).toContain('https://blobs.demo.invalid/demo-downloads/');
    const expiresMs = Date.parse(body.download.expiresAt);
    expect(expiresMs).toBeGreaterThan(Date.now());
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 301_000);
    expect(t.store.chat.downloadTokens.get(token)?.disposition).toBe('inline');
    expect(new URL(body.download.url).searchParams.get('response-content-disposition') ?? '').toMatch(/^inline/);
    const blobId = t.store.meetings.findRecording(id, ready.id)?.blobId;
    const auditRows = await t.fixtures.auditRows(host.orgId);
    expect(auditRows.some((r) => r.action === 'blob.download_issued' && r.objectType === 'blob' && r.objectId === blobId)).toBe(true);

    const fetched = await t.fetchFn(body.download.url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('Accept-Ranges')).toBe('bytes');
    expect(fetched.headers.get('Content-Disposition')?.startsWith('inline;')).toBe(true);
    expect(fetched.headers.get('Content-Length')).toBe(String(sampleBytes.byteLength));
    expect(fetched.headers.get('Content-Type')).toBe('video/mp4');
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(new Uint8Array(sampleBytes));
  });

  it('serves attachment disposition when asked, and rejects a bad disposition with 400', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ready = await t.readyRecording(host, id);
    const { body } = await downloadUrl(t, host, id, ready.id, 'attachment');
    expect(new URL(body.download.url).searchParams.get('response-content-disposition') ?? '').toMatch(/^attachment/);
    const fetched = await t.fetchFn(body.download.url);
    expect(fetched.headers.get('Content-Disposition')?.startsWith('attachment;')).toBe(true);
    await fetched.arrayBuffer();

    const bad = await t.call(host, 'GET', `/v1/meetings/${id}/recordings/${ready.id}/download?disposition=banana`);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('invalid_request');
  });

  it('answers 409 before ready and 404 for a missing recording', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);
    const notReady = await t.call(host, 'GET', `/v1/meetings/${id}/recordings/${started.id}/download`);
    expect(notReady.status).toBe(409);
    expect(((await notReady.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect((await t.call(host, 'GET', `/v1/meetings/${id}/recordings/${crypto.randomUUID()}/download`)).status).toBe(404);
    expect((await t.call(host, 'GET', `/v1/meetings/${id}/recordings/nope/download`)).status).toBe(400);
  });

  it('answers Range with 206 slices, clamped ends, 416 unsatisfiable, and 200 for malformed ranges', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ready = await t.readyRecording(host, id);
    const { body } = await downloadUrl(t, host, id, ready.id);
    const total = sampleBytes.byteLength;
    const fetchRange = (range: string) => t.fetchFn(body.download.url, { headers: { range } });

    const head = await fetchRange('bytes=0-9');
    expect(head.status).toBe(206);
    expect(head.headers.get('Content-Range')).toBe(`bytes 0-9/${total}`);
    expect(head.headers.get('Content-Length')).toBe('10');
    expect(head.headers.get('Accept-Ranges')).toBe('bytes');
    expect(new Uint8Array(await head.arrayBuffer())).toEqual(new Uint8Array(sampleBytes.subarray(0, 10)));

    const open = await fetchRange('bytes=10-');
    expect(open.status).toBe(206);
    expect(open.headers.get('Content-Range')).toBe(`bytes 10-${total - 1}/${total}`);
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(new Uint8Array(sampleBytes.subarray(10)));

    const suffix = await fetchRange('bytes=-5');
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('Content-Range')).toBe(`bytes ${total - 5}-${total - 1}/${total}`);
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(new Uint8Array(sampleBytes.subarray(total - 5)));

    const clamped = await fetchRange('bytes=5-999999');
    expect(clamped.status).toBe(206);
    expect(clamped.headers.get('Content-Range')).toBe(`bytes 5-${total - 1}/${total}`);
    await clamped.arrayBuffer();

    for (const bad of ['bytes=999999-', 'bytes=5-3', 'bytes=-0']) {
      const res = await fetchRange(bad);
      expect(res.status).toBe(416);
      expect(res.headers.get('Content-Range')).toBe(`bytes */${total}`);
      expect(res.headers.get('Accept-Ranges')).toBe('bytes');
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    }

    const malformed = await fetchRange('bytes=abc-def');
    expect(malformed.status).toBe(200);
    expect(malformed.headers.get('Content-Length')).toBe(String(total));
    expect(new Uint8Array(await malformed.arrayBuffer())).toEqual(new Uint8Array(sampleBytes));
  });

  it('serves the seeded sample through its file:// source URL in this test runtime', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { browserSession: true });
    fetchFn.setActingUser(ALEX_ID);
    const seeded = store.meetings.recordingsForMeeting(SEED_MEETING_ID)[0];
    const res = await fetchFn(`/v1/meetings/${SEED_MEETING_ID}/recordings/${seeded.id}/download`);
    expect(res.status).toBe(200);
    const { download } = (await res.json()) as { download: { url: string } };
    const fetched = await fetchFn(download.url);
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(new Uint8Array(sampleBytes));
  });
});

describe('DELETE recording', () => {
  it('deletes a ready recording and its blob, audits it, then answers 404', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ready = await t.readyRecording(host, id);
    const blobId = t.store.meetings.findRecording(id, ready.id)?.blobId;
    expect(blobId).toBeTruthy();

    const nonHost = await t.call(peer, 'DELETE', `/v1/meetings/${id}/recordings/${ready.id}`);
    expect(nonHost.status).toBe(403);

    const deleted = await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${ready.id}`);
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe('');
    expect(t.store.chat.blobs.has(blobId!)).toBe(false);
    expect(await t.fixtures.auditActions(host.orgId)).toContain('meeting.recording_deleted');
    const deletedAudits = (await t.fixtures.auditRows(host.orgId)).filter((r) => r.action === 'meeting.recording_deleted');
    expect(deletedAudits).toEqual([
      expect.objectContaining({ objectType: 'meeting_recording', objectId: ready.id }),
    ]);
    expect(((await (await t.call(host, 'GET', `/v1/meetings/${id}/recordings`)).json()) as { data: unknown[] }).data).toEqual([]);
    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${ready.id}`)).status).toBe(404);
  });

  it('refuses active and processing recordings with 409, and allows a failed one', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);
    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${started.id}`)).status).toBe(409);

    const record = t.store.meetings.findRecording(id, started.id)!;
    record.status = 'processing';
    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${started.id}`)).status).toBe(409);

    record.status = 'failed';
    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${started.id}`)).status).toBe(204);
  });
});

describe('activeRecording on meeting reads', () => {
  it('is null on list, detail, and join when idle, and the active row when recording', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);

    const listIdle = (await (await t.call(host, 'GET', '/v1/meetings')).json()) as {
      data: Array<{ id: string; activeRecording: unknown }>;
    };
    expect(listIdle.data.find((m) => m.id === id)?.activeRecording).toBeNull();
    const detailIdle = (await (await t.call(host, 'GET', `/v1/meetings/${id}`)).json()) as { activeRecording: unknown };
    expect(detailIdle.activeRecording).toBeNull();
    const joinIdle = (await (await t.call(peer, 'POST', `/v1/meetings/${id}/join`, {})).json()) as {
      activeRecording: unknown;
    };
    expect(joinIdle.activeRecording).toBeNull();

    const started = await t.startOk(host, id);
    const expected = { id: started.id, sessionNumber: 1, status: 'recording', startedBy: host.userId };
    const listActive = (await (await t.call(host, 'GET', '/v1/meetings')).json()) as {
      data: Array<{ id: string; activeRecording: unknown }>;
    };
    expect(listActive.data.find((m) => m.id === id)?.activeRecording).toMatchObject(expected);
    const detailActive = (await (await t.call(host, 'GET', `/v1/meetings/${id}`)).json()) as { activeRecording: unknown };
    expect(detailActive.activeRecording).toMatchObject(expected);
    const joinActive = (await (await t.call(peer, 'POST', `/v1/meetings/${id}/join`, {})).json()) as {
      activeRecording: { id: string } | null;
    };
    expect(joinActive.activeRecording?.id).toBe(started.id);
  });

  it('is null on a call even while a recording row is active', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    await t.startOk(host, id);
    const meeting = t.store.meetings.meetings.get(id)!;
    meeting.kind = 'call';
    meeting.conversationId = await t.channelId(host, peer);
    const detail = (await (await t.call(host, 'GET', `/v1/meetings/${id}`)).json()) as { activeRecording: unknown };
    expect(detail.activeRecording).toBeNull();
  });

  it('is null for a rejected caller on detail and list, but visible to host, admitted and lobby', async () => {
    const t = setup();
    const host = await t.person();
    const admitted = await t.person();
    const lobby = await t.person();
    const rejected = await t.person();
    const id = await t.liveMeeting(host, [admitted.userId, lobby.userId, rejected.userId], { isLobbyEnabled: true });
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${admitted.userId}/admit`, {})).status).toBe(200);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${rejected.userId}/deny`, {})).status).toBe(200);
    // The lobby person knocks and waits, never admitted.
    expect((await t.call(lobby, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(409);

    const started = await t.startOk(host, id);
    const activeOfDetail = async (who: Person) =>
      ((await (await t.call(who, 'GET', `/v1/meetings/${id}`)).json()) as {
        activeRecording: { id: string } | null;
      }).activeRecording;
    expect((await activeOfDetail(host))?.id).toBe(started.id);
    expect((await activeOfDetail(admitted))?.id).toBe(started.id);
    expect((await activeOfDetail(lobby))?.id).toBe(started.id);
    expect(await activeOfDetail(rejected)).toBeNull();

    const rejectedList = (await (await t.call(rejected, 'GET', '/v1/meetings')).json()) as {
      data: Array<{ id: string; activeRecording: unknown }>;
    };
    expect(rejectedList.data.find((m) => m.id === id)?.activeRecording).toBeNull();
    const hostList = (await (await t.call(host, 'GET', '/v1/meetings')).json()) as {
      data: Array<{ id: string; activeRecording: { id: string } | null }>;
    };
    expect(hostList.data.find((m) => m.id === id)?.activeRecording?.id).toBe(started.id);
  });

  it('rides on PATCH and host control answers while running, and is null after end', async () => {
    const t = setup();
    const host = await t.person();
    const peerA = await t.person();
    const peerB = await t.person();
    const extra = await t.person();
    const id = await t.liveMeeting(host, [peerA.userId, peerB.userId], { isLobbyEnabled: true });
    const started = await t.startOk(host, id);
    const activeKeys = ['id', 'isConsentEnforced', 'isOptIn', 'sessionNumber', 'startedAt', 'startedBy', 'status', 'updatedAt'];
    const expectActive = async (res: Response) => {
      expect(res.status).toBe(200);
      const body = (await res.json()) as { activeRecording: Record<string, unknown> | null };
      expect(Object.keys(body.activeRecording ?? {}).sort()).toEqual(activeKeys);
      expect(body.activeRecording).toMatchObject({ id: started.id, startedBy: host.userId, isConsentEnforced: false, isOptIn: true });
    };

    await expectActive(await t.call(host, 'PATCH', `/v1/meetings/${id}`, { isChatEnabled: false }));
    await expectActive(await t.call(host, 'POST', `/v1/meetings/${id}/participants`, { userIds: [extra.userId] }));
    await expectActive(await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peerA.userId}/admit`, {}));
    await expectActive(await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peerB.userId}/deny`, {}));
    await expectActive(await t.call(host, 'POST', `/v1/meetings/${id}/participants/${extra.userId}/admit`, {}));
    await expectActive(await t.call(host, 'POST', `/v1/meetings/${id}/participants/${extra.userId}/kick`, {}));

    const endedRes = await t.call(host, 'POST', `/v1/meetings/${id}/end`, {});
    expect(endedRes.status).toBe(200);
    const ended = (await endedRes.json()) as { activeRecording: unknown };
    expect(ended.activeRecording).toBeNull();
    const detail = (await (await t.call(host, 'GET', `/v1/meetings/${id}`)).json()) as { activeRecording: unknown };
    expect(detail.activeRecording).toBeNull();
  });
});

describe('realtime recording frames', () => {
  it('sends recording_changed to lobby and admitted but not rejected, and recording_ready only to session readers', async () => {
    const t = setup();
    const host = await t.person();
    const admitted = await t.person();
    const lobby = await t.person();
    const rejected = await t.person();
    const id = await t.liveMeeting(host, [admitted.userId, lobby.userId, rejected.userId], { isLobbyEnabled: true });
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${admitted.userId}/admit`, {})).status).toBe(200);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${rejected.userId}/deny`, {})).status).toBe(200);

    const hostFrames = t.listen(host);
    const admittedFrames = t.listen(admitted);
    const lobbyFrames = t.listen(lobby);
    const rejectedFrames = t.listen(rejected);

    const started = await t.startOk(host, id);
    for (const frames of [hostFrames, admittedFrames, lobbyFrames]) {
      const changed = t.framesOf(frames, 'meeting.recording_changed');
      expect(changed).toHaveLength(1);
      expect(changed[0].data).toMatchObject({
        meetingId: id,
        recordingId: started.id,
        sessionNumber: 1,
        status: 'recording',
        startedBy: host.userId,
        endedAt: null,
        endReason: null,
        isConsentEnforced: false,
        isOptIn: true,
      });
      expect(changed[0].data.updatedAt).toEqual(expect.any(String));
    }
    expect(t.framesOf(rejectedFrames, 'meeting.recording_changed')).toEqual([]);

    await t.stopOk(host, id, started.id);
    finalizeRecordingToReady(t.store, started.id);
    for (const frames of [hostFrames, admittedFrames]) {
      const ready = t.framesOf(frames, 'meeting.recording_ready');
      expect(ready).toHaveLength(1);
      expect(ready[0].data.meetingId).toBe(id);
      expect((ready[0].data.recording as RecordingBody).id).toBe(started.id);
      expect((ready[0].data.recording as RecordingBody).status).toBe('ready');
    }
    expect(t.framesOf(lobbyFrames, 'meeting.recording_ready')).toEqual([]);
    expect(t.framesOf(rejectedFrames, 'meeting.recording_ready')).toEqual([]);
  });

  it('sends recording_deleted only to session readers, with the ids and no recording body', async () => {
    const t = setup();
    const host = await t.person();
    const admitted = await t.person();
    const lobby = await t.person();
    const rejected = await t.person();
    const id = await t.liveMeeting(host, [admitted.userId, lobby.userId, rejected.userId], { isLobbyEnabled: true });
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${admitted.userId}/admit`, {})).status).toBe(200);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${rejected.userId}/deny`, {})).status).toBe(200);
    const ready = await t.readyRecording(host, id);

    const hostFrames = t.listen(host);
    const admittedFrames = t.listen(admitted);
    const lobbyFrames = t.listen(lobby);
    const rejectedFrames = t.listen(rejected);

    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${ready.id}`)).status).toBe(204);
    for (const frames of [hostFrames, admittedFrames]) {
      expect(t.framesOf(frames, 'meeting.recording_deleted')).toEqual([
        { type: 'meeting.recording_deleted', data: { meetingId: id, recordingId: ready.id } },
      ]);
    }
    expect(t.framesOf(lobbyFrames, 'meeting.recording_deleted')).toEqual([]);
    expect(t.framesOf(rejectedFrames, 'meeting.recording_deleted')).toEqual([]);
  });
});

describe('meeting close stops the active recording', () => {
  it('stops it as stopping with meeting_ended, keeps the lock until finished, and frames the change', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const peer2 = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);
    const hostFrames = t.listen(host);

    const usedBefore = t.store.meetings.orgUsedRecordingBytes(host.orgId);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/end`, {})).status).toBe(200);
    const record = t.store.meetings.findRecording(id, started.id)!;
    // Contract mode: the recording stays `stopping` until the harness finishes it.
    expect(record).toMatchObject({ status: 'stopping', endReason: 'meeting_ended' });
    expect(record.endedAt).toBeNull();
    expect(record.sizeBytes).toBeNull();
    // A stopping recording does not count against the org quota yet.
    expect(t.store.meetings.orgUsedRecordingBytes(host.orgId)).toBe(usedBefore);
    expect(t.store.meetings.activeRecordingForMeeting(id)).toBeNull();
    const changed = t.framesOf(hostFrames, 'meeting.recording_changed');
    expect(changed.map((f) => f.data.status)).toContain('stopping');
    expect(changed[changed.length - 1].data.endReason).toBe('meeting_ended');

    // Stop on the ended meeting still answers 200 while stopping.
    expect((await t.stopOk(host, id, started.id)).status).toBe('stopping');

    const otherId = await t.liveMeeting(host, [peer2.userId]);
    const busy = await t.call(host, 'POST', `/v1/meetings/${otherId}/recordings`, {});
    expect(busy.status).toBe(503);
    expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('recording_busy');

    finalizeRecordingToReady(t.store, started.id);
    expect((await t.startOk(host, otherId)).status).toBe('recording');
  });

  it('finishes a browser-started recording to ready after the meeting closes', async () => {
    const t = setup(true);
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/end`, {})).status).toBe(200);
    expect(t.store.meetings.findRecording(id, started.id)?.status).toBe('stopping');
    await sleep(450);
    expect(t.store.meetings.findRecording(id, started.id)?.status).toBe('processing');
    await sleep(500);
    const record = t.store.meetings.findRecording(id, started.id)!;
    expect(record.status).toBe('ready');
    expect(record.blobId).toBeTruthy();
    expect(t.store.chat.blobs.get(record.blobId!)?.status).toBe('ready');
  });

  it('clears recording timers and rows on reset', async () => {
    const t = setup(true);
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);
    expect(t.store.meetings.recordingTimers.size).toBeGreaterThan(0);

    t.store.reset();
    expect(t.store.meetings.recordingTimers.size).toBe(0);
    expect(t.store.meetings.findRecordingById(started.id)).toBeUndefined();
    await sleep(700);
    expect(t.store.meetings.findRecordingById(started.id)).toBeUndefined();
    expect(t.store.meetings.recordingsForMeeting(SEED_MEETING_ID)).toHaveLength(1);
  });
});

describe('simulated media session recording flag', () => {
  it('suppresses mic and camera on connect while recording, then follows roster changes until leave', async () => {
    const roster = createFixtureRosterSource();
    roster.setRecording(SEED_MEETING_ID, true);
    const adapter = createSimulatedAdapter(roster);
    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: SEED_MEETING_ID,
      micOn: true,
      cameraOn: true,
      suppressAutoPublishIfRecording: true,
    });
    expect(session.getSnapshot().isRecording).toBe(true);
    const local = session.getSnapshot().participants.find((p) => p.isLocal)!;
    expect(local.micOn).toBe(false);
    expect(local.cameraOn).toBe(false);

    roster.setRecording(SEED_MEETING_ID, false);
    expect(session.getSnapshot().isRecording).toBe(false);

    await session.leave();
    roster.setRecording(SEED_MEETING_ID, true);
    expect(session.getSnapshot().isRecording).toBe(false);
  });

  it('publishes requested devices when suppression is not set, even while recording', async () => {
    const roster = createFixtureRosterSource();
    roster.setRecording(SEED_MEETING_ID, true);
    const adapter = createSimulatedAdapter(roster);
    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: SEED_MEETING_ID,
      micOn: true,
      cameraOn: false,
    });
    expect(session.getSnapshot().isRecording).toBe(true);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.micOn).toBe(true);
    await session.leave();
  });

  it('reads the store roster flag and suppresses a late simulated joiner', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const roster = createStoreRosterSource(t.store);
    expect(roster.isRecording?.(id)).toBe(false);

    const seen: boolean[] = [];
    const unsubscribe = roster.onRecordingChange?.(id, (next) => seen.push(next));
    const started = await t.startOk(host, id);
    expect(roster.isRecording?.(id)).toBe(true);

    const adapter = createSimulatedAdapter(roster);
    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: host.userId,
      userId: host.userId,
      meetingId: id,
      micOn: true,
      cameraOn: true,
      suppressAutoPublishIfRecording: true,
    });
    expect(session.getSnapshot().isRecording).toBe(true);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)).toMatchObject({ micOn: false, cameraOn: false });
    await session.leave();

    await t.stopOk(host, id, started.id);
    finalizeRecordingToReady(t.store, started.id);
    expect(roster.isRecording?.(id)).toBe(false);
    expect(seen).toEqual([true, true, false]);
    unsubscribe?.();
  });
});

describe('contract recording hook', () => {
  function mp4(size = 256): Uint8Array {
    const bytes = new Uint8Array(size);
    bytes.set(new TextEncoder().encode('ftyp'), 4);
    bytes.set(new TextEncoder().encode('isom'), 8);
    return bytes;
  }

  it('moves stopping to processing synchronously, then to ready with the exact bytes', async () => {
    const t = setup();
    const hook = createRecordingContractHook(t.store);
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const hostFrames = t.listen(host);
    const started = await t.startOk(host, id);
    await t.stopOk(host, id, started.id);

    const bytes = mp4();
    await hook.finishRecording({ orgId: host.orgId, recordingId: started.id, roomName: 'room', bytes });
    const processing = t.store.meetings.findRecording(id, started.id)!;
    expect(processing).toMatchObject({ status: 'processing', endReason: 'host_stopped' });
    expect(processing.endedAt).not.toBeNull();
    // Delete is refused while processing.
    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${started.id}`)).status).toBe(409);

    await sleep(150);
    const ready = t.store.meetings.findRecording(id, started.id)!;
    expect(ready).toMatchObject({ status: 'ready', sizeBytes: bytes.byteLength, durationSeconds: 5 });
    expect(ready.blobId).toBeTruthy();
    expect(hook.recordingBlobId(started.id)).toBe(ready.blobId);
    const blob = t.store.chat.blobs.get(ready.blobId!)!;
    expect(blob.ownerUserId).toBe('');
    expect(blob.finalBytes).toEqual(bytes);

    const readyFrames = t.framesOf(hostFrames, 'meeting.recording_ready');
    expect(readyFrames).toHaveLength(1);
    expect(Object.keys(readyFrames[0].data).sort()).toEqual(['meetingId', 'recording']);

    // The issued download serves the exact bytes, full and ranged; the general blob routes refuse.
    const downloadRes = await t.call(host, 'GET', `/v1/meetings/${id}/recordings/${started.id}/download`);
    expect(downloadRes.status).toBe(200);
    const { download } = (await downloadRes.json()) as { download: { url: string } };
    const whole = await t.fetchFn(download.url);
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);
    const ranged = await t.fetchFn(download.url, { headers: { range: 'bytes=4-11' } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('Content-Range')).toBe(`bytes 4-11/${bytes.byteLength}`);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(bytes.subarray(4, 12));
    expect((await t.call(host, 'GET', `/v1/blobs/${ready.blobId}`)).status).toBe(403);
    expect((await t.call(host, 'GET', `/v1/blobs/${ready.blobId}/download`)).status).toBe(403);
  });

  it('fails a recording whose finished bytes are not an MP4, and the failed row deletes', async () => {
    const t = setup();
    const hook = createRecordingContractHook(t.store);
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const started = await t.startOk(host, id);
    await t.stopOk(host, id, started.id);

    await hook.finishRecording({
      orgId: host.orgId,
      recordingId: started.id,
      roomName: 'room',
      bytes: new TextEncoder().encode('x'.repeat(128)),
    });
    await sleep(150);
    const failed = t.store.meetings.findRecording(id, started.id)!;
    expect(failed).toMatchObject({ status: 'failed', endReason: 'processing_failed' });
    expect(hook.recordingBlobId(started.id)).toBeNull();

    expect((await t.call(host, 'DELETE', `/v1/meetings/${id}/recordings/${started.id}`)).status).toBe(204);
    const list = (await (await t.call(host, 'GET', `/v1/meetings/${id}/recordings`)).json()) as { data: unknown[] };
    expect(list.data).toEqual([]);
  });

  it('ignores unknown and already-ready recordings', async () => {
    const t = setup();
    const hook = createRecordingContractHook(t.store);
    const host = await t.person();
    const peer = await t.person();
    const id = await t.liveMeeting(host, [peer.userId]);
    const ready = await t.readyRecording(host, id);
    const blobIdBefore = t.store.meetings.findRecording(id, ready.id)?.blobId;

    await hook.finishRecording({ orgId: host.orgId, recordingId: crypto.randomUUID(), roomName: 'room', bytes: mp4() });
    await hook.finishRecording({ orgId: host.orgId, recordingId: ready.id, roomName: 'room', bytes: mp4(64) });
    await sleep(80);
    const after = t.store.meetings.findRecording(id, ready.id)!;
    expect(after.status).toBe('ready');
    expect(after.blobId).toBe(blobIdBefore);
    expect(hook.recordingBlobId(crypto.randomUUID())).toBeNull();
  });
});


