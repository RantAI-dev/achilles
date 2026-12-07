// W3-5 acceptance: meetings on the noop media plane, the 60 s join token, the signed LiveKit webhook
// and the reaper. scripts/contract.sh starts the server with ACHILLES_MEDIA_PLANE=noop and the
// LiveKit key and secret below, so the server signs tokens and verifies webhooks with them.
// Written by the lead before the build.
import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";

import { exec } from "./fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { api, deactivateInDb, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";

const LIVEKIT_KEY = "contract-livekit-key";
const LIVEKIT_SECRET = "contract-livekit-secret-0123456789abcdef";
const WEBHOOK_PATH = "/internal/webhooks/livekit";
const INSTANT_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TWELVE_HOURS = 12 * 3600;

interface Participant { userId: string; role: string; admissionState: string; isConnected: boolean }
interface MeetingDetail {
  id: string; kind: string; status: string; title: string; hostId: string; endReason: string | null;
  isLocked: boolean; isLobbyEnabled: boolean; participants: Participant[];
}
interface Join { token: string; serverUrl: string; roomName: string; identity: string; expiresAt: string }

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

function decodeJwt(token: string): { header: Record<string, unknown>; claims: Record<string, unknown> } {
  const [h, c, s] = token.split(".");
  const expected = createHmac("sha256", LIVEKIT_SECRET).update(`${h}.${c}`).digest("base64url");
  expect(s).toBe(expected);
  return { header: JSON.parse(Buffer.from(h, "base64url").toString()), claims: JSON.parse(Buffer.from(c, "base64url").toString()) };
}

/** A LiveKit-style webhook JWT: HS256, `iss` the key, `sha256` the base64 SHA-256 of `body`. */
function webhookToken(body: string, opts: { secret?: string; iss?: string; exp?: number; nbf?: number; alg?: string; sha?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: opts.alg ?? "HS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: opts.iss ?? LIVEKIT_KEY,
    nbf: opts.nbf ?? now,
    exp: opts.exp ?? now + 300,
    sha256: opts.sha ?? createHash("sha256").update(body).digest("base64"),
  }));
  const sig = createHmac("sha256", opts.secret ?? LIVEKIT_SECRET).update(`${header}.${claims}`).digest("base64url");
  return `${header}.${claims}.${sig}`;
}

function postWebhook(target: ContractTarget, body: string, token?: string, contentType = "application/webhook+json"): Promise<Response> {
  const headers: Record<string, string> = { "content-type": contentType };
  if (token !== undefined) headers.authorization = token;
  return target.fetch(WEBHOOK_PATH, { method: "POST", headers, body });
}

function event(kind: string, roomName: string, participant?: { sid: string; identity: string }, id = `EV_${crypto.randomUUID()}`): string {
  return JSON.stringify({
    event: kind,
    id,
    createdAt: String(Math.floor(Date.now() / 1000)),
    room: { sid: "RM_contract", name: roomName },
    ...(participant ? { participant: { ...participant, state: "ACTIVE" } } : {}),
  });
}

async function send(target: ContractTarget, body: string): Promise<void> {
  const res = await postWebhook(target, body, webhookToken(body));
  expect(res.status, await res.text()).toBe(204);
}

async function create(target: ContractTarget, host: Person, body: Record<string, unknown>): Promise<MeetingDetail> {
  return json<MeetingDetail>(await api(target, "POST", "/v1/meetings", { cookie: host.cookie, body }), 201);
}

async function read(target: ContractTarget, who: Person, id: string): Promise<MeetingDetail> {
  return json<MeetingDetail>(await api(target, "GET", `/v1/meetings/${id}`, { cookie: who.cookie }), 200);
}

async function join(target: ContractTarget, who: Person, id: string): Promise<Join> {
  return json<Join>(await api(target, "POST", `/v1/meetings/${id}/join`, { cookie: who.cookie, body: {} }), 200);
}

function connected(m: MeetingDetail, userId: string): boolean {
  const p = m.participants.find((row) => row.userId === userId);
  if (!p) throw new Error(`${userId} is not a participant`);
  return p.isConnected;
}

describeContract("meetings", (target) => {
  test("/v1/auth/me lists meetings when a media plane is configured", async () => {
    const me = await person(target(), "member");
    const body = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: me.cookie }), 200);
    expect(body.capabilities).toContain("meetings");
  });

  test("create returns the meeting idle with the host first and every invitee admitted", async () => {
    const org = await orgWithRoles(target());
    const res = await api(target(), "POST", "/v1/meetings", {
      cookie: org.member.cookie,
      body: { kind: "scheduled", title: "  Quarterly roadmap review  ", participantIds: [org.guest.userId, org.admin.userId] },
    });
    const m = await json<MeetingDetail & Record<string, unknown>>(res, 201);
    expectCamelCaseKeys(m);
    expect(Object.keys(m).sort()).toEqual([
      "calendarEventId", "conversationId", "createdAt", "endReason", "endedAt", "hostId", "id", "isLobbyEnabled",
      "isLocked", "kind", "participants", "startedAt", "status", "title", "updatedAt",
    ]);
    expect(m).toMatchObject({ kind: "scheduled", status: "idle", title: "Quarterly roadmap review", hostId: org.member.userId, isLocked: false, isLobbyEnabled: false, endReason: null, startedAt: null });
    expect(m.createdAt as string).toMatch(INSTANT_AT);
    expect(m.participants[0]).toEqual({ userId: org.member.userId, role: "host", admissionState: "admitted", isConnected: false });
    expect(m.participants.slice(1).map((p) => p.userId).sort()).toEqual([org.admin.userId, org.guest.userId].sort());
    expect(m.participants.every((p) => p.admissionState === "admitted")).toBe(true);
  });

  test("a guest cannot create, and a bad body names each field", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member");
    await expectErrorEnvelope(await api(target(), "POST", "/v1/meetings", { cookie: org.guest.cookie, body: { kind: "instant", title: "Sync", participantIds: [] } }), "permission_denied");
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: "instant", title: "   ", participantIds: [] }, "/title"],
      [{ kind: "instant", title: "x".repeat(201), participantIds: [] }, "/title"],
      [{ kind: "call", title: "Sync", participantIds: [] }, "/kind"],
      [{ kind: "instant", title: "Sync", participantIds: [outsider.userId] }, "/participantIds/0"],
      [{ kind: "instant", title: "Sync", participantIds: [org.admin.userId, org.admin.userId] }, "/participantIds/1"],
      [{ kind: "instant", title: "Sync", participantIds: [org.member.userId] }, "/participantIds/0"],
    ];
    for (const [body, field] of cases) {
      const err = await expectErrorEnvelope(await api(target(), "POST", "/v1/meetings", { cookie: org.member.cookie, body }), "invalid_request");
      expect((err.error.errors ?? []).map((e) => e.field)).toContain(field);
    }
    await expectErrorEnvelope(await api(target(), "POST", "/v1/meetings", { cookie: org.member.cookie, body: { kind: "instant", title: "Sync", participantIds: [], extra: 1 } }), "invalid_request");
  });

  test("only participants in the meeting's org can read it; everyone else gets the same 404", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "owner");
    const m = await create(target(), org.member, { kind: "instant", title: "Vendor shortlist", participantIds: [org.guest.userId] });
    expect((await read(target(), org.guest, m.id)).id).toBe(m.id);
    for (const who of [org.admin, org.owner, outsider]) {
      await expectErrorEnvelope(await api(target(), "GET", `/v1/meetings/${m.id}`, { cookie: who.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m.id}/join`, { cookie: who.cookie, body: {} }), "not_found");
    }
    await expectErrorEnvelope(await api(target(), "GET", `/v1/meetings/${Bun.randomUUIDv7()}`, { cookie: org.member.cookie }), "not_found");
  });

  test("the list holds only the caller's meetings, newest first, paginated", async () => {
    const org = await orgWithRoles(target());
    const first = await create(target(), org.member, { kind: "instant", title: "Standup", participantIds: [org.admin.userId] });
    const second = await create(target(), org.admin, { kind: "scheduled", title: "Hiring panel", participantIds: [org.member.userId] });
    await create(target(), org.owner, { kind: "instant", title: "Board prep", participantIds: [] });
    const page1 = await json<{ data: MeetingDetail[]; nextCursor: string | null }>(await api(target(), "GET", "/v1/meetings?limit=1", { cookie: org.member.cookie }), 200);
    expect(page1.data.map((m) => m.id)).toEqual([second.id]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await json<{ data: MeetingDetail[]; nextCursor: string | null }>(
      await api(target(), "GET", `/v1/meetings?limit=1&cursor=${encodeURIComponent(page1.nextCursor ?? "")}`, { cookie: org.member.cookie }), 200);
    expect(page2.data.map((m) => m.id)).toEqual([first.id]);
    expect(page2.nextCursor).toBeNull();
    await expectErrorEnvelope(await api(target(), "GET", "/v1/meetings?limit=-1", { cookie: org.member.cookie }), "invalid_request");
  });

  test("join mints a 60 s token for this room only, never with admin grants, and makes the meeting live", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Design crit", participantIds: [org.admin.userId] });
    const j = await join(target(), org.admin, m.id);
    expect(Object.keys(j).sort()).toEqual(["expiresAt", "identity", "roomName", "serverUrl", "token"]);
    expect(j.serverUrl).toMatch(/^wss?:\/\//);
    expect(j.expiresAt).toMatch(INSTANT_AT);
    const { header, claims } = decodeJwt(j.token);
    expect(header.alg).toBe("HS256");
    expect(Object.keys(claims).sort()).toEqual(["exp", "iss", "metadata", "name", "nbf", "sub", "video"]);
    expect(claims.iss).toBe(LIVEKIT_KEY);
    expect(claims.sub).toBe(j.identity);
    expect((claims.exp as number) - (claims.nbf as number)).toBe(60);
    expect(Math.abs((claims.nbf as number) - Date.now() / 1000)).toBeLessThan(30);
    expect(new Date(j.expiresAt).getTime()).toBe((claims.exp as number) * 1000);
    expect(claims.video).toEqual({ room: j.roomName, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
    expect(JSON.parse(claims.metadata as string)).toEqual({ meetingId: m.id, userId: org.admin.userId, orgId: org.orgId });
    expect((await read(target(), org.member, m.id)).status).toBe("live");
  });

  test("lock and lobby stop a participant before any token, never the host", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Budget sign-off", participantIds: [org.admin.userId] });
    await exec("UPDATE meetings SET is_locked = true WHERE id = $1", m.id);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m.id}/join`, { cookie: org.admin.cookie, body: {} }), "meeting_locked");
    await join(target(), org.member, m.id);
    await exec("UPDATE meetings SET is_locked = false, is_lobby_enabled = true WHERE id = $1", m.id);
    await exec("UPDATE meeting_participants SET admission_state = 'waiting' WHERE meeting_id = $1 AND user_id = $2", m.id, org.admin.userId);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m.id}/join`, { cookie: org.admin.cookie, body: {} }), "meeting_not_admitted");
    await exec("UPDATE meeting_participants SET admission_state = 'admitted' WHERE meeting_id = $1 AND user_id = $2", m.id, org.admin.userId);
    await join(target(), org.admin, m.id);
  });

  test("the webhook refuses anything not signed for this body, key and time", async () => {
    const body = event("room_started", "m_unknown");
    const now = Math.floor(Date.now() / 1000);
    const bad: (string | undefined)[] = [
      undefined,
      "not-a-jwt",
      webhookToken(body, { secret: "another-secret-another-secret-0000" }),
      webhookToken(body, { iss: "another-key" }),
      webhookToken(body, { exp: now - 60 }),
      webhookToken(body, { nbf: now + 60 }),
      webhookToken(body, { alg: "none" }),
      webhookToken(body, { sha: createHash("sha256").update(`${body} `).digest("base64") }),
      webhookToken(`${body} `),
    ];
    for (const token of bad) {
      const res = await postWebhook(target(), body, token);
      await expectErrorEnvelope(res, "unauthenticated");
    }
    await expectErrorEnvelope(await postWebhook(target(), body, webhookToken(body), "text/plain"), "unsupported_media_type");
    await send(target(), body);
  });

  test("presence follows the participant sid, and a repeated event id changes nothing", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Incident review", participantIds: [org.admin.userId] });
    const j = await join(target(), org.admin, m.id);
    const joined1 = event("participant_joined", j.roomName, { sid: "PA_one", identity: j.identity });
    await send(target(), joined1);
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(true);

    await send(target(), event("participant_joined", j.roomName, { sid: "PA_two", identity: j.identity }));
    await send(target(), event("participant_left", j.roomName, { sid: "PA_one", identity: j.identity }));
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(true);

    await send(target(), event("participant_left", j.roomName, { sid: "PA_two", identity: j.identity }));
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(false);
    await send(target(), joined1);
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(false);
  });

  test("a join from a deactivated member is evicted instead of marked connected", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Offboarding handover", participantIds: [org.admin.userId] });
    const j = await join(target(), org.admin, m.id);
    await deactivateInDb(target(), org.orgId, org.admin.userId);
    await send(target(), event("participant_joined", j.roomName, { sid: "PA_late", identity: j.identity }));
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(false);
  });

  test("an empty instant meeting ends after 60 s and cannot be joined again", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Quick sync", participantIds: [] });
    await join(target(), org.member, m.id);
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 50, kind: "meetings.reap" });
    expect((await read(target(), org.member, m.id)).status).toBe("live");
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 61, kind: "meetings.reap" });
    const ended = await read(target(), org.member, m.id);
    expect(ended).toMatchObject({ status: "ended", endReason: "empty" });
    await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m.id}/join`, { cookie: org.member.cookie, body: {} }), "meeting_ended");
  });

  test("an empty scheduled meeting goes idle and can start again", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Weekly product sync", participantIds: [] });
    await join(target(), org.member, m.id);
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 61, kind: "meetings.reap" });
    expect(await read(target(), org.member, m.id)).toMatchObject({ status: "idle", endReason: null });
    await join(target(), org.member, m.id);
    expect((await read(target(), org.member, m.id)).status).toBe("live");
  });

  test("a connected meeting survives the empty check and ends at 12 h", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Launch war room", participantIds: [] });
    const j = await join(target(), org.member, m.id);
    await send(target(), event("participant_joined", j.roomName, { sid: "PA_host", identity: j.identity }));
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 61, kind: "meetings.reap" });
    expect((await read(target(), org.member, m.id)).status).toBe("live");
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: TWELVE_HOURS + 1, kind: "meetings.reap" });
    const ended = await read(target(), org.member, m.id);
    expect(ended).toMatchObject({ status: "ended", endReason: "max_duration" });
    expect(connected(ended, org.member.userId)).toBe(false);
  });
});
