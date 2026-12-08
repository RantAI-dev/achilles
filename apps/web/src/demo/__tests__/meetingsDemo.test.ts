import { describe, expect, it } from 'bun:test';
import {
  DEMO_LIVEKIT_KEY,
  DEMO_LIVEKIT_SECRET,
  signJoinToken,
  verifyLiveKitWebhook,
} from '../meetingsJwt';
import { DemoStore } from '../store';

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
  it('advances clock per-store, reaps empty instant and scheduled meetings, and resets on store.reset()', async () => {
    const store = new DemoStore();
    const fixtures = store.contractFixtures();
    const orgId = [...store.orgs.keys()][0];
    const [scheduled] = [...store.meetings.meetings.values()];
    expect(scheduled).toBeDefined();
    scheduled.status = 'live';
    scheduled.startedAtMs = store.meetings.nowMs();
    scheduled.emptySinceMs = store.meetings.nowMs();

    const instantId = crypto.randomUUID();
    store.meetings.meetings.set(instantId, {
      ...scheduled,
      id: instantId,
      kind: 'instant',
      status: 'live',
      livekitRoomName: `m_${instantId}`,
      startedAtMs: store.meetings.nowMs(),
      emptySinceMs: store.meetings.nowMs(),
      participants: scheduled.participants.map((p) => ({ ...p, connectedAtMs: null, livekitSid: null })),
    });

    // Other job kinds do not advance the meetings clock.
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 100, kind: 'other.job' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(store.meetings.clockOffsetMs).toBe(0);

    // 40 s is under the 60 s empty threshold.
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 40, kind: 'meetings.reap' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(store.meetings.meetings.get(instantId)?.status).toBe('live');

    // +21 s reaches 61 s and reaps both.
    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 21, kind: 'meetings.reap' })).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      retried: 0,
    });
    expect(store.meetings.meetings.get(instantId)).toMatchObject({ status: 'ended', endReason: 'empty' });
    expect(scheduled).toMatchObject({ status: 'idle', endReason: null });

    store.reset();
    expect(store.meetings.clockOffsetMs).toBe(0);
  });

  it('reaps a connected meeting at 12 hours with max_duration and clears connected state', async () => {
    const store = new DemoStore();
    const fixtures = store.contractFixtures();
    const orgId = [...store.orgs.keys()][0];
    const [m] = [...store.meetings.meetings.values()];
    m.kind = 'instant';
    m.status = 'live';
    m.startedAtMs = store.meetings.nowMs();
    m.emptySinceMs = null;
    m.participants[0].connectedAtMs = store.meetings.nowMs();
    m.participants[0].livekitSid = 'PA_1';

    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 61, kind: 'meetings.reap' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(m.status).toBe('live');

    expect(
      await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 12 * 3600 + 1, kind: 'meetings.reap' })
    ).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      retried: 0,
    });
    expect(m).toMatchObject({ status: 'ended', endReason: 'max_duration' });
    expect(m.participants[0].connectedAtMs).toBeNull();
    expect(m.participants[0].livekitSid).toBeNull();
  });
});
