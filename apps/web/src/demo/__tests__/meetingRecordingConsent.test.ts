// Demo-door answers to the recording notice: the consent route and `connectionId` on start, with the
// statuses and codes of the server (crates/achilles-server/src/meetings/recording_consent.rs).
import { describe, expect, it } from 'bun:test';
import { storedRecordingConsents } from '../handlers/meetingRecordingConsent';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

async function setup() {
  const store = new DemoStore();
  const fetchFn = createDemoFetchWithStore(store, { browserSession: false });
  const fixtures = store.contractFixtures();
  const orgId = await fixtures.createOrg('Consent Org');
  const person = async (): Promise<{ userId: string; cookie: string }> => {
    const { userId } = await fixtures.createUser({ orgId });
    store.createSession(`session-${userId}`, userId, orgId);
    return { userId, cookie: `achilles_session=session-${userId}` };
  };
  const call = (who: { cookie: string }, method: string, path: string, body?: unknown, type = 'application/json') =>
    fetchFn(path, {
      method,
      headers: { cookie: who.cookie, ...(body === undefined ? {} : { 'content-type': type }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const host = await person();
  const peer = await person();
  const outsider = await person();
  const created = await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Sync', participantIds: [peer.userId] });
  const meetingId = ((await created.json()) as { id: string }).id;
  expect((await call(host, 'POST', `/v1/meetings/${meetingId}/join`, {})).status).toBe(200);
  const start = (body: unknown) => call(host, 'POST', `/v1/meetings/${meetingId}/recordings`, body);
  return { store, call, person, host, peer, outsider, meetingId, start };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function started(t: Setup, body: unknown = {}): Promise<string> {
  const res = await t.start(body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const consentPath = (t: Setup, recordingId: string) =>
  `/v1/meetings/${t.meetingId}/recordings/${recordingId}/consent`;
const row = (revision: number, connectionId = 'PA_1', decision = 'stay') => ({ connectionId, decision, revision });
const failure = async (res: Response) => {
  const { error } = (await res.json()) as { error: { code: string; errors?: { field: string; code: string }[] } };
  return [res.status, error.code, ...(error.errors ?? []).map((e) => `${e.field}:${e.code}`)];
};

describe('demo recording consent', () => {
  it('stores a stay and answers the newest row for a repeated or older revision', async () => {
    const t = await setup();
    const path = consentPath(t, await started(t));
    const first = await t.call(t.peer, 'PUT', path, row(3));
    expect(first.status).toBe(200);
    const body = (await first.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['connectionId', 'decidedAt', 'decision', 'revision']);
    expect(body).toMatchObject(row(3));
    for (const revision of [3, 1]) {
      expect(await (await t.call(t.peer, 'PUT', path, row(revision))).json()).toEqual(body);
    }
  });

  it('refuses a body or an id the server refuses', async () => {
    const t = await setup();
    const path = consentPath(t, await started(t));
    const bad = async (body: unknown, type?: string) => failure(await t.call(t.peer, 'PUT', path, body, type));
    expect(await bad(row(1), 'text/plain')).toEqual([415, 'unsupported_media_type']);
    expect(await bad(undefined)).toEqual([415, 'unsupported_media_type']);
    expect((await bad({ ...row(1), extra: 1 })).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect((await bad({ connectionId: 'PA_1', decision: 'stay' })).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect((await bad(row(1, 'PA_1', 'maybe'))).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect((await bad(row(1.5))).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect((await bad(row(2_147_483_648))).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect(await bad(row(0, 'no spaces'))).toEqual([400, 'invalid_request', '/connectionId:invalid_format', '/revision:out_of_range']);
    expect((await bad(row(1, 'x'.repeat(129)))).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect((await failure(await t.call(t.peer, 'PUT', consentPath(t, 'nope'), row(1)))).slice(0, 2)).toEqual([400, 'invalid_request']);
    expect(await bad(row(1_000_001))).toEqual([400, 'invalid_request', '/revision:out_of_range']);
    expect((await t.call(t.peer, 'PUT', path, row(1_000_000))).status).toBe(200);
  });

  it('answers 404 to anyone who is not an admitted participant, and for an unknown recording', async () => {
    const t = await setup();
    const path = consentPath(t, await started(t));
    expect((await failure(await t.call({ cookie: '' }, 'PUT', path, row(1))))[0]).toBe(401);
    expect(await failure(await t.call(t.outsider, 'PUT', path, row(1)))).toEqual([404, 'not_found']);
    const meeting = t.store.meetings.meetings.get(t.meetingId)!;
    const peer = meeting.participants.find((p) => p.userId === t.peer.userId)!;
    for (const admissionState of ['pending', 'rejected'] as const) {
      peer.admissionState = admissionState;
      expect(await failure(await t.call(t.peer, 'PUT', path, row(1)))).toEqual([404, 'not_found']);
    }
    expect(await failure(await t.call(t.host, 'PUT', consentPath(t, crypto.randomUUID()), row(1)))).toEqual([404, 'not_found']);
  });

  it('refuses every withdrawal, also one with an old revision, and stores nothing', async () => {
    const t = await setup();
    const recordingId = await started(t);
    const path = consentPath(t, recordingId);
    expect((await t.call(t.peer, 'PUT', path, row(2))).status).toBe(200);
    for (const revision of [1, 3]) {
      expect(await failure(await t.call(t.peer, 'PUT', path, row(revision, 'PA_1', 'withdraw')))).toEqual([
        409, 'recording_withdrawal_not_supported',
      ]);
    }
    const recording = t.store.meetings.findRecording(t.meetingId, recordingId)!;
    expect(storedRecordingConsents(recording)).toHaveLength(1);
  });

  it('accepts a stay only while starting or recording', async () => {
    const t = await setup();
    const recordingId = await started(t);
    const path = consentPath(t, recordingId);
    const recording = t.store.meetings.findRecording(t.meetingId, recordingId)!;
    recording.status = 'starting';
    expect((await t.call(t.peer, 'PUT', path, row(1))).status).toBe(200);
    for (const status of ['stopping', 'processing', 'ready', 'failed'] as const) {
      recording.status = status;
      expect(await failure(await t.call(t.peer, 'PUT', path, row(2)))).toEqual([409, 'recording_not_active']);
    }
    expect((await t.call(t.peer, 'PUT', path, row(1))).status).toBe(200);
  });

  it('holds 20 revisions per connection and 50 connections per person and recording', async () => {
    const t = await setup();
    const path = consentPath(t, await started(t));
    for (let revision = 1; revision <= 20; revision += 1) {
      expect((await t.call(t.peer, 'PUT', path, row(revision))).status).toBe(200);
    }
    expect(await failure(await t.call(t.peer, 'PUT', path, row(21)))).toEqual([409, 'conflict']);
    for (let n = 2; n <= 50; n += 1) {
      expect((await t.call(t.peer, 'PUT', path, row(1, `PA_${n}`))).status).toBe(200);
    }
    expect(await failure(await t.call(t.peer, 'PUT', path, row(1, 'PA_51')))).toEqual([409, 'conflict']);
    expect((await t.call(t.host, 'PUT', path, row(1, 'PA_51'))).status).toBe(200);
  });

  it('stores the own stay of the host on a start with a connection id, and keeps {} valid', async () => {
    const t = await setup();
    expect(await failure(await t.start({ connectionId: 'no spaces' }))).toEqual([
      400, 'invalid_request', '/connectionId:invalid_format',
    ]);
    expect((await failure(await t.start({ connectionId: 7 }))).slice(0, 2)).toEqual([400, 'invalid_request']);
    const recordingId = await started(t, { connectionId: 'PA_host' });
    const recording = t.store.meetings.findRecording(t.meetingId, recordingId)!;
    expect(storedRecordingConsents(recording)).toMatchObject([
      { userId: t.host.userId, connectionId: 'PA_host', decision: 'stay', revision: 1 },
    ]);
    const answer = await t.call(t.host, 'PUT', consentPath(t, recordingId), row(1, 'PA_host'));
    expect(await answer.json()).toMatchObject(row(1, 'PA_host'));
    expect(storedRecordingConsents(recording)).toHaveLength(1);
    const detail = (await (await t.call(t.host, 'GET', `/v1/meetings/${t.meetingId}`)).json()) as {
      activeRecording: { isConsentEnforced: boolean };
    };
    expect(detail.activeRecording.isConsentEnforced).toBe(false);
  });
});
