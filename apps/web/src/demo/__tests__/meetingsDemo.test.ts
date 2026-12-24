import { describe, expect, it } from 'bun:test';
import {
  DEMO_LIVEKIT_KEY,
  DEMO_LIVEKIT_SECRET,
  signJoinToken,
  verifyLiveKitWebhook,
} from '../meetingsJwt';
import type { MeetingHostAction } from '../meetingsStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function makeWebhookJwt(
  body: string,
  opts: {
    secret?: string;
    alg?: string;
    iss?: string;
    exp?: number | null;
    nbf?: number | null;
    sha256?: string | null;
  } = {}
): Promise<string> {
  const now = 1_700_000_000;
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: opts.alg ?? 'HS256', typ: 'JWT' })));
  const digestBuf = await crypto.subtle.digest('SHA-256', encoder.encode(body));
  const claims: Record<string, unknown> = {
    iss: opts.iss ?? DEMO_LIVEKIT_KEY,
    sha256: opts.sha256 === undefined ? toBase64(new Uint8Array(digestBuf)) : opts.sha256,
  };
  if (opts.exp !== null) claims.exp = opts.exp ?? now + 60;
  if (opts.nbf !== null && opts.nbf !== undefined) claims.nbf = opts.nbf;

  const claimsB64 = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const input = `${headerB64}.${claimsB64}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(opts.secret ?? DEMO_LIVEKIT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(input));
  return `${input}.${toBase64Url(new Uint8Array(sig))}`;
}

describe('meetingsJwt webhook verification', () => {
  const now = 1_700_000_000;
  const body = JSON.stringify({ id: 'EV_1', event: 'room_started' });
  const bodyBytes = encoder.encode(body);

  it('accepts valid raw and Bearer tokens within clock skew', async () => {
    const token = await makeWebhookJwt(body, { nbf: now + 10, exp: now - 10 });
    expect(await verifyLiveKitWebhook(token, bodyBytes, now)).toBe(true);
    expect(await verifyLiveKitWebhook(`Bearer ${token}`, bodyBytes, now)).toBe(true);
  });

  it('rejects expired, not-yet-valid, wrong-alg, wrong-key, wrong-secret, and tampered-body tokens', async () => {
    expect(await verifyLiveKitWebhook('', bodyBytes, now)).toBe(false);
    expect(await verifyLiveKitWebhook('not.a.jwt', bodyBytes, now)).toBe(false);
    expect(await verifyLiveKitWebhook(await makeWebhookJwt(body, { alg: 'none' }), bodyBytes, now)).toBe(false);
    expect(
      await verifyLiveKitWebhook(await makeWebhookJwt(body, { secret: 'wrong-secret-0123456789abcdef0123' }), bodyBytes, now)
    ).toBe(false);
    expect(await verifyLiveKitWebhook(await makeWebhookJwt(body, { iss: 'other-key' }), bodyBytes, now)).toBe(false);
    expect(await verifyLiveKitWebhook(await makeWebhookJwt(body, { exp: now - 11 }), bodyBytes, now)).toBe(false);
    expect(await verifyLiveKitWebhook(await makeWebhookJwt(body, { nbf: now + 11 }), bodyBytes, now)).toBe(false);
    expect(await verifyLiveKitWebhook(await makeWebhookJwt(body, { exp: null }), bodyBytes, now)).toBe(false);
    expect(await verifyLiveKitWebhook(await makeWebhookJwt(`${body} `), bodyBytes, now)).toBe(false);
  });

  it('signs 60 s join tokens with video grants', async () => {
    const signed = await signJoinToken(
      'm_test',
      { identity: 'p_1', name: 'Alex Morgan', metadata: '{"meetingId":"m_1"}' },
      now
    );
    expect(signed.expiresAtSecs).toBe(now + 60);
    expect(signed.token.split('.')).toHaveLength(3);
  });
});

describe('MeetingsStore reaper clock', () => {
  it('evaluates Date.now() + advanceSeconds per pass without mutating a persistent clock', async () => {
    const store = new DemoStore();
    const fixtures = store.contractFixtures();
    const orgId = [...store.orgs.keys()][0];
    const [scheduled] = [...store.meetings.meetings.values()];
    expect(scheduled).toBeDefined();
    scheduled.status = 'live';
    scheduled.startedAtMs = Date.now();
    scheduled.emptySinceMs = Date.now();

    const instantId = crypto.randomUUID();
    store.meetings.meetings.set(instantId, {
      ...scheduled,
      id: instantId,
      kind: 'instant',
      status: 'live',
      livekitRoomName: `m_${instantId}`,
      startedAtMs: Date.now(),
      emptySinceMs: Date.now(),
      participants: scheduled.participants.map((p) => ({ ...p, connectedAtMs: null, livekitSid: null })),
    });

    // Other job kinds do not reap meetings.
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 100, kind: 'other.job' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });

    // 40 s is under the 60 s empty threshold; a second 40 s pass is still under 60 s (no cumulative offset).
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 40, kind: 'meetings.reap' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 40, kind: 'meetings.reap' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(store.meetings.meetings.get(instantId)?.status).toBe('live');

    // 61 s in a single pass reaps both: instant -> ended, scheduled -> idle + rotated room.
    const oldRoom = scheduled.livekitRoomName;
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 61, kind: 'meetings.reap' })).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      retried: 0,
    });
    expect(store.meetings.meetings.get(instantId)).toMatchObject({ status: 'ended', endReason: 'empty' });
    expect(scheduled).toMatchObject({ status: 'idle', endReason: null });
    expect(scheduled.livekitRoomName).not.toBe(oldRoom);
  });

  it('reaps a connected instant meeting at 12 h as ended and a connected scheduled meeting as idle', async () => {
    const store = new DemoStore();
    const fixtures = store.contractFixtures();
    const orgId = [...store.orgs.keys()][0];
    const [scheduled] = [...store.meetings.meetings.values()];
    const initialRoom = scheduled.livekitRoomName;
    scheduled.status = 'live';
    scheduled.isLocked = true;
    scheduled.startedAtMs = Date.now();
    scheduled.emptySinceMs = null;
    scheduled.participants[0].connectedAtMs = Date.now();
    scheduled.participants[0].livekitSid = 'PA_sched';

    const instantId = crypto.randomUUID();
    const instant = {
      ...scheduled,
      id: instantId,
      kind: 'instant' as const,
      status: 'live' as const,
      livekitRoomName: `m_${instantId}`,
      startedAtMs: Date.now(),
      emptySinceMs: null,
      participants: scheduled.participants.map((p) => ({ ...p })),
    };
    store.meetings.meetings.set(instantId, instant);
    const closed: string[] = [];
    store.meetings.onHostAction(instantId, (a) => closed.push(`instant:${a.kind}`));
    store.meetings.onHostAction(scheduled.id, (a) => closed.push(`scheduled:${a.kind}`));

    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 61, kind: 'meetings.reap' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(instant.status).toBe('live');
    expect(scheduled.status).toBe('live');

    expect(
      await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 12 * 3600 + 1, kind: 'meetings.reap' })
    ).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      retried: 0,
    });
    expect(instant).toMatchObject({ status: 'ended', endReason: 'max_duration' });
    // The server deletes the room at 12 h, so a connected stage sees it close.
    expect(closed.sort()).toEqual(['instant:end', 'scheduled:end']);
    expect(instant.participants[0].connectedAtMs).toBeNull();
    expect(scheduled).toMatchObject({ status: 'idle', endReason: null, isLocked: false });
    expect(scheduled.livekitRoomName).not.toBe(initialRoom);
    expect(scheduled.participants[0].connectedAtMs).toBeNull();
  });
});

describe('MeetingsStore markConnected and onHostAction', () => {
  it('updates connection state and emptySinceMs via markConnected', () => {
    const store = new DemoStore();
    const [meeting] = [...store.meetings.meetings.values()];
    meeting.status = 'live';
    meeting.startedAtMs = Date.now();
    meeting.emptySinceMs = Date.now();

    const host = meeting.participants[0];
    const guest = meeting.participants[1];
    store.meetings.markConnected(meeting.id, host.userId, true);
    expect(host.connectedAtMs).not.toBeNull();
    expect(meeting.emptySinceMs).toBeNull();

    store.meetings.markConnected(meeting.id, guest.userId, true);
    store.meetings.markConnected(meeting.id, host.userId, false);
    expect(host.connectedAtMs).toBeNull();
    expect(meeting.emptySinceMs).toBeNull();

    store.meetings.markConnected(meeting.id, guest.userId, false);
    expect(guest.connectedAtMs).toBeNull();
    expect(meeting.emptySinceMs).not.toBeNull();
  });

  it('fires onHostAction for mute, mute_all, kick, and end handlers and supports unsubscribe', async () => {
    const store = new DemoStore();
    const demoFetch = createDemoFetchWithStore(store, { browserSession: true });
    const [meeting] = [...store.meetings.meetings.values()];
    demoFetch.setActingUser(meeting.hostId);

    const actions: MeetingHostAction[] = [];
    const unsubscribe = store.meetings.onHostAction(meeting.id, (action) => actions.push(action));

    expect((await demoFetch(`/v1/meetings/${meeting.id}/join`, { method: 'POST' })).status).toBe(200);
    const targetUserId = meeting.participants[1].userId;

    expect((await demoFetch(`/v1/meetings/${meeting.id}/participants/${targetUserId}/mute`, { method: 'POST' })).status).toBe(204);
    expect((await demoFetch(`/v1/meetings/${meeting.id}/mute-all`, { method: 'POST' })).status).toBe(204);
    expect((await demoFetch(`/v1/meetings/${meeting.id}/participants/${targetUserId}/kick`, { method: 'POST' })).status).toBe(200);
    expect((await demoFetch(`/v1/meetings/${meeting.id}/end`, { method: 'POST' })).status).toBe(200);

    expect(actions).toEqual([
      { kind: 'mute', userId: targetUserId },
      { kind: 'mute_all', hostId: meeting.hostId },
      { kind: 'kick', userId: targetUserId },
      { kind: 'end' },
    ]);

    unsubscribe();
    expect((await demoFetch(`/v1/meetings/${meeting.id}/join`, { method: 'POST' })).status).toBe(200);
    await demoFetch(`/v1/meetings/${meeting.id}/mute-all`, { method: 'POST' });
    expect(actions).toHaveLength(4);
  });

  it('carries participantId on every detail row, equal to the demo join identity', async () => {
    const store = new DemoStore();
    const demoFetch = createDemoFetchWithStore(store, { browserSession: true });
    const [meeting] = [...store.meetings.meetings.values()];
    const invitee = meeting.participants.find((p) => p.role !== 'host')!;
    demoFetch.setActingUser(invitee.userId);

    const joinRes = await demoFetch(`/v1/meetings/${meeting.id}/join`, { method: 'POST' });
    expect(joinRes.status).toBe(200);
    const join = (await joinRes.json()) as { identity: string };

    const detailRes = await demoFetch(`/v1/meetings/${meeting.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      participants: Array<{ participantId: string; userId: string }>;
    };
    for (const row of detail.participants) {
      expect(typeof row.participantId).toBe('string');
      expect(row.participantId.length).toBeGreaterThan(0);
    }
    expect(detail.participants.find((p) => p.userId === invitee.userId)?.participantId).toBe(join.identity);
  });

  it('says on the detail and the join, not on the list, that devices are held after a reconnect', async () => {
    const store = new DemoStore();
    const demoFetch = createDemoFetchWithStore(store, { browserSession: true });
    const [meeting] = [...store.meetings.meetings.values()];
    demoFetch.setActingUser(meeting.participants.find((p) => p.role !== 'host')!.userId);
    const read = async (path: string, method = 'GET') => {
      const res = await demoFetch(path, { method });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };
    expect((await read(`/v1/meetings/${meeting.id}`)).holdDevicesAfterReconnect).toBe(true);
    expect((await read(`/v1/meetings/${meeting.id}/join`, 'POST')).holdDevicesAfterReconnect).toBe(true);
    const rows = (await read('/v1/meetings')).data as Record<string, unknown>[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((row) => 'holdDevicesAfterReconnect' in row)).toBe(false);
  });

  it('rejects a malformed participant id with 400 before any permission check, as the server does', async () => {
    const store = new DemoStore();
    const demoFetch = createDemoFetchWithStore(store, { browserSession: true });
    const [meeting] = [...store.meetings.meetings.values()];
    const invitee = meeting.participants.find((p) => p.role !== 'host')!;
    demoFetch.setActingUser(invitee.userId);

    for (const action of ['admit', 'deny', 'kick', 'mute']) {
      const res = await demoFetch(`/v1/meetings/${meeting.id}/participants/not-a-uuid/${action}`, { method: 'POST' });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_request');
    }
  });
});
