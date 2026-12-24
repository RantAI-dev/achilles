// W3-6 acceptance: the lobby, lock, mute, kick and end, run by the host through the server, on the noop
// media plane. Job writes (remove_participant, delete_room) are pinned in the achilles-meetings
// PostgreSQL tests; this suite pins what a caller sees. Written by the lead before the build.
import { expect, test } from "bun:test";

import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { connected, create, event, join, type MeetingDetail, participant, read, send } from "./meetings-fixtures.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";

const DETAIL_KEYS = [
  "activeRecording", "calendarEventId", "conversationId", "createdAt", "endReason", "endedAt", "expiresAt", "holdDevicesAfterReconnect", "hostId", "id",
  "isChatEnabled", "isLobbyEnabled", "isLocked", "kind", "participants", "scheduleState", "startedAt", "status",
  "title", "updatedAt",
];

function call(target: ContractTarget, who: Person, method: string, path: string, body?: unknown): Promise<Response> {
  return api(target, method, path, { cookie: who.cookie, body });
}

async function ok(target: ContractTarget, who: Person, method: string, path: string, body?: unknown): Promise<MeetingDetail> {
  return json<MeetingDetail>(await call(target, who, method, path, body), 200);
}

async function noContent(target: ContractTarget, who: Person, path: string): Promise<void> {
  const res = await call(target, who, "POST", path, {});
  expect(res.status, await res.text()).toBe(204);
}

const settings = (t: ContractTarget, host: Person, id: string, body: Record<string, unknown>) =>
  ok(t, host, "PATCH", `/v1/meetings/${id}`, body);
const admit = (t: ContractTarget, host: Person, id: string, userId: string) =>
  ok(t, host, "POST", `/v1/meetings/${id}/participants/${userId}/admit`, {});
const deny = (t: ContractTarget, host: Person, id: string, userId: string) =>
  ok(t, host, "POST", `/v1/meetings/${id}/participants/${userId}/deny`, {});
const kick = (t: ContractTarget, host: Person, id: string, userId: string) =>
  ok(t, host, "POST", `/v1/meetings/${id}/participants/${userId}/kick`, {});
const end = (t: ContractTarget, host: Person, id: string) => ok(t, host, "POST", `/v1/meetings/${id}/end`, {});

async function joinFails(target: ContractTarget, who: Person, id: string, code: string): Promise<void> {
  await expectErrorEnvelope(await call(target, who, "POST", `/v1/meetings/${id}/join`, {}), code);
}

/** Marks `who` connected the way LiveKit does, through a signed participant_joined webhook. */
async function connect(target: ContractTarget, who: Person, id: string, sid: string): Promise<string> {
  const j = await join(target, who, id);
  await send(target, event("participant_joined", j.roomName, { sid, identity: j.identity }));
  return j.identity;
}

/** Every host-only route, aimed where a target is needed at `targetId`. */
function hostRoutes(id: string, targetId: string): [string, string, unknown][] {
  return [
    ["PATCH", `/v1/meetings/${id}`, { isLocked: true }],
    ["POST", `/v1/meetings/${id}/participants/${targetId}/admit`, {}],
    ["POST", `/v1/meetings/${id}/participants/${targetId}/deny`, {}],
    ["POST", `/v1/meetings/${id}/participants/${targetId}/kick`, {}],
    ["POST", `/v1/meetings/${id}/participants/${targetId}/mute`, {}],
    ["POST", `/v1/meetings/${id}/mute-all`, {}],
    ["POST", `/v1/meetings/${id}/end`, {}],
  ];
}

describeContract("meetings.host", (target) => {
  test("/v1/auth/me lists meetings.host with meetings", async () => {
    const me = await person(target(), "member");
    const body = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: me.cookie }), 200);
    expect(body.capabilities).toContain("meetings");
    expect(body.capabilities).toContain("meetings.host");
  });

  test("callers without a meeting tuple get the same 404 on every host route; invitees get 403", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "owner");
    const m = await create(target(), org.member, { kind: "instant", title: "Contract renewal", participantIds: [org.guest.userId] });
    await join(target(), org.member, m.id);
    for (const [method, path, body] of hostRoutes(m.id, org.guest.userId)) {
      for (const who of [org.admin, org.owner, outsider]) {
        await expectErrorEnvelope(await call(target(), who, method, path, body), "not_found");
      }
      await expectErrorEnvelope(await call(target(), org.guest, method, path, body), "permission_denied");
    }
    for (const [method, path, body] of hostRoutes(Bun.randomUUIDv7(), org.guest.userId)) {
      await expectErrorEnvelope(await call(target(), org.member, method, path, body), "not_found");
    }
    const after = await read(target(), org.member, m.id);
    expect(after).toMatchObject({ status: "live", isLocked: false, isLobbyEnabled: false });
    expect(participant(after, org.guest.userId).admissionState).toBe("admitted");
  });

  test("a guest without a tuple gets 404 on a lobby meeting and never enters the lobby", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Supplier onboarding", participantIds: [org.admin.userId], isLobbyEnabled: true });
    await joinFails(target(), org.guest, m.id, "not_found");
    const after = await read(target(), org.member, m.id);
    expect(after.participants.map((p) => p.userId).sort()).toEqual([org.admin.userId, org.member.userId].sort());
  });

  test("a target who is not in the meeting is 404, and the host cannot be admitted, denied or kicked", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Pricing review", participantIds: [org.admin.userId] });
    await join(target(), org.member, m.id);
    for (const action of ["admit", "deny", "kick", "mute"]) {
      await expectErrorEnvelope(await call(target(), org.member, "POST", `/v1/meetings/${m.id}/participants/${org.owner.userId}/${action}`, {}), "not_found");
    }
    for (const action of ["admit", "deny", "kick"]) {
      await expectErrorEnvelope(await call(target(), org.member, "POST", `/v1/meetings/${m.id}/participants/${org.member.userId}/${action}`, {}), "conflict");
    }
  });

  test("action routes take no body or {}, refuse unknown fields with 400 and non-JSON with 415", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Pipeline review", participantIds: [org.admin.userId] });
    await connect(target(), org.admin, m.id, "PA_admin");
    const routes = [
      `/v1/meetings/${m.id}/participants/${org.admin.userId}/admit`,
      `/v1/meetings/${m.id}/participants/${org.admin.userId}/deny`,
      `/v1/meetings/${m.id}/participants/${org.admin.userId}/kick`,
      `/v1/meetings/${m.id}/participants/${org.admin.userId}/mute`,
      `/v1/meetings/${m.id}/mute-all`,
      `/v1/meetings/${m.id}/end`,
    ];
    for (const path of routes) {
      await expectErrorEnvelope(await call(target(), org.member, "POST", path, { extra: 1 }), "invalid_request");
      const headers = { "content-type": "text/plain", origin: WEB_ORIGIN, "x-forwarded-for": freshIp(), cookie: `achilles_session=${org.member.cookie}` };
      await expectErrorEnvelope(await target().fetch(path, { method: "POST", headers, body: "admit" }), "unsupported_media_type");
    }
    const after = await read(target(), org.member, m.id);
    expect(after.status).toBe("live");
    expect(participant(after, org.admin.userId)).toMatchObject({ admissionState: "admitted", isConnected: true });
    const noBody = await api(target(), "POST", `/v1/meetings/${m.id}/participants/${org.admin.userId}/mute`, { cookie: org.member.cookie });
    expect(noBody.status, await noBody.text()).toBe(204);
  });

  test("settings need at least one known boolean field", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Hiring sync", participantIds: [] });
    const path = `/v1/meetings/${m.id}`;
    await expectErrorEnvelope(await call(target(), org.member, "PATCH", path, {}), "invalid_request");
    const bad = await expectErrorEnvelope(await call(target(), org.member, "PATCH", path, { isLocked: "yes", isLobbyEnabled: 1 }), "invalid_request");
    expect((bad.error.errors ?? []).map((e) => e.field).sort()).toEqual(["/isLobbyEnabled", "/isLocked"]);
    await expectErrorEnvelope(await call(target(), org.member, "PATCH", path, { isLocked: true, extra: 1 }), "invalid_request");
    const nulls = await expectErrorEnvelope(await call(target(), org.member, "PATCH", path, { isLocked: null }), "invalid_request");
    expect((nulls.error.errors ?? []).map((e) => e.field)).toEqual(["/isLocked"]);
    await expectErrorEnvelope(await call(target(), org.member, "POST", "/v1/meetings", { kind: "instant", title: "Sync", participantIds: [], isLobbyEnabled: null }), "invalid_request");
    const updated = await settings(target(), org.member, m.id, { isLocked: true, isLobbyEnabled: true });
    expect(Object.keys(updated).sort()).toEqual(DETAIL_KEYS);
    expect(updated).toMatchObject({ isLocked: true, isLobbyEnabled: true });
  });

  test("lobby: a join asks to enter, the host admits without minting a token, then the join succeeds", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Quarterly board prep", participantIds: [org.admin.userId, org.guest.userId], isLobbyEnabled: true });
    expect(m.isLobbyEnabled).toBe(true);
    expect(participant(m, org.member.userId).admissionState).toBe("admitted");
    expect(participant(m, org.admin.userId).admissionState).toBe("pending");
    expect(participant(m, org.guest.userId).admissionState).toBe("pending");

    await join(target(), org.member, m.id);
    await joinFails(target(), org.admin, m.id, "meeting_not_admitted");
    let seen = await read(target(), org.member, m.id);
    expect(participant(seen, org.admin.userId).admissionState).toBe("waiting");
    expect(participant(seen, org.guest.userId).admissionState).toBe("pending");
    await joinFails(target(), org.admin, m.id, "meeting_not_admitted");

    const admitted = await admit(target(), org.member, m.id, org.admin.userId);
    expect(Object.keys(admitted).sort()).toEqual(DETAIL_KEYS);
    expect(participant(admitted, org.admin.userId).admissionState).toBe("admitted");
    expect((await admit(target(), org.member, m.id, org.admin.userId)).participants).toEqual(admitted.participants);
    await join(target(), org.admin, m.id);

    await joinFails(target(), org.guest, m.id, "meeting_not_admitted");
    const denied = await deny(target(), org.member, m.id, org.guest.userId);
    expect(participant(denied, org.guest.userId).admissionState).toBe("rejected");
    expect(participant(await deny(target(), org.member, m.id, org.guest.userId), org.guest.userId).admissionState).toBe("rejected");
    await joinFails(target(), org.guest, m.id, "meeting_rejected");
    seen = await read(target(), org.member, m.id);
    expect(participant(seen, org.guest.userId).admissionState).toBe("rejected");

    await admit(target(), org.member, m.id, org.guest.userId);
    await join(target(), org.guest, m.id);
    await expectErrorEnvelope(await call(target(), org.member, "POST", `/v1/meetings/${m.id}/participants/${org.guest.userId}/deny`, {}), "conflict");
  });

  test("turning the lobby on holds absent invitees only; turning it off lets the lobby in but not the rejected", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Release go/no-go", participantIds: [org.admin.userId, org.owner.userId, org.guest.userId] });
    await connect(target(), org.member, m.id, "PA_host");
    await connect(target(), org.admin, m.id, "PA_admin");

    let s = await settings(target(), org.member, m.id, { isLobbyEnabled: true });
    expect(participant(s, org.member.userId).admissionState).toBe("admitted");
    expect(participant(s, org.admin.userId).admissionState).toBe("admitted");
    expect(connected(s, org.admin.userId)).toBe(true);
    expect(participant(s, org.owner.userId).admissionState).toBe("pending");
    expect(participant(s, org.guest.userId).admissionState).toBe("pending");
    s = await settings(target(), org.member, m.id, { isLobbyEnabled: true });
    expect(participant(s, org.owner.userId).admissionState).toBe("pending");

    await joinFails(target(), org.owner, m.id, "meeting_not_admitted");
    await deny(target(), org.member, m.id, org.guest.userId);
    s = await settings(target(), org.member, m.id, { isLobbyEnabled: false });
    expect(s.isLobbyEnabled).toBe(false);
    expect(participant(s, org.owner.userId).admissionState).toBe("admitted");
    expect(participant(s, org.guest.userId).admissionState).toBe("rejected");
    await join(target(), org.owner, m.id);
    await joinFails(target(), org.guest, m.id, "meeting_rejected");
  });

  test("lock refuses new joins from everyone but the host and evicts nobody; unlock lets them in", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Audit walkthrough", participantIds: [org.admin.userId, org.owner.userId] });
    await connect(target(), org.admin, m.id, "PA_admin");
    const locked = await settings(target(), org.member, m.id, { isLocked: true });
    expect(locked.isLocked).toBe(true);
    expect(connected(locked, org.admin.userId)).toBe(true);
    await joinFails(target(), org.owner, m.id, "meeting_locked");
    await join(target(), org.member, m.id);
    expect((await settings(target(), org.member, m.id, { isLocked: false })).isLocked).toBe(false);
    await join(target(), org.owner, m.id);
  });

  test("kick disconnects, rejects and keeps the person out, even if LiveKit reports them again", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Vendor dispute call", participantIds: [org.admin.userId] });
    await connect(target(), org.member, m.id, "PA_host");
    const identity = await connect(target(), org.admin, m.id, "PA_admin");
    const kicked = await kick(target(), org.member, m.id, org.admin.userId);
    expect(Object.keys(kicked).sort()).toEqual(DETAIL_KEYS);
    expect(participant(kicked, org.admin.userId)).toMatchObject({ admissionState: "rejected", isConnected: false });
    await joinFails(target(), org.admin, m.id, "meeting_rejected");
    await send(target(), event("participant_joined", `m_${m.id}`, { sid: "PA_admin_again", identity }));
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(false);
    expect(connected(await read(target(), org.member, m.id), org.member.userId)).toBe(true);
  });

  test("kicking the last connected person starts the empty timer", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Late-night incident", participantIds: [org.admin.userId] });
    await join(target(), org.member, m.id);
    await connect(target(), org.admin, m.id, "PA_admin");
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 61, kind: "meetings.reap" });
    expect((await read(target(), org.member, m.id)).status).toBe("live");
    await kick(target(), org.member, m.id, org.admin.userId);
    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 61, kind: "meetings.reap" });
    expect(await read(target(), org.member, m.id)).toMatchObject({ status: "ended", endReason: "empty" });
  });

  test("mute one and mute all answer 204 on a live meeting and 409 when it is not live", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "All-hands rehearsal", participantIds: [org.admin.userId] });
    await expectErrorEnvelope(await call(target(), org.member, "POST", `/v1/meetings/${m.id}/participants/${org.admin.userId}/mute`, {}), "conflict");
    await expectErrorEnvelope(await call(target(), org.member, "POST", `/v1/meetings/${m.id}/mute-all`, {}), "conflict");
    await connect(target(), org.admin, m.id, "PA_admin");
    await noContent(target(), org.member, `/v1/meetings/${m.id}/participants/${org.admin.userId}/mute`);
    await noContent(target(), org.member, `/v1/meetings/${m.id}/participants/${org.member.userId}/mute`);
    await noContent(target(), org.member, `/v1/meetings/${m.id}/mute-all`);
    expect(connected(await read(target(), org.member, m.id), org.admin.userId)).toBe(true);
  });

  test("ending an instant meeting ends it for good; ending again changes nothing", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Customer escalation", participantIds: [org.admin.userId] });
    await connect(target(), org.member, m.id, "PA_host");
    await connect(target(), org.admin, m.id, "PA_admin");
    const ended = await end(target(), org.member, m.id);
    expect(ended).toMatchObject({ status: "ended", endReason: "host_ended" });
    expect(ended.participants.every((p) => !p.isConnected)).toBe(true);
    const again = await end(target(), org.member, m.id);
    expect(again).toMatchObject({ status: "ended", endReason: "host_ended", updatedAt: (ended as unknown as { updatedAt: string }).updatedAt });
    await joinFails(target(), org.admin, m.id, "meeting_ended");
    await expectErrorEnvelope(await call(target(), org.member, "PATCH", `/v1/meetings/${m.id}`, { isLocked: true }), "meeting_ended");
    await expectErrorEnvelope(await call(target(), org.member, "POST", `/v1/meetings/${m.id}/participants/${org.admin.userId}/admit`, {}), "meeting_ended");
  });

  test("an instant meeting that never started can be ended", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Cancelled huddle", participantIds: [] });
    expect(await end(target(), org.member, m.id)).toMatchObject({ status: "ended", endReason: "host_ended" });
  });

  test("ending a scheduled meeting closes the session and resets lock and admissions for the next one", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Weekly ops review", participantIds: [org.admin.userId, org.owner.userId, org.guest.userId], isLobbyEnabled: true });
    const firstRoom = (await join(target(), org.member, m.id)).roomName;
    expect(firstRoom).toBe(`m_${m.id}`);
    await joinFails(target(), org.admin, m.id, "meeting_not_admitted");
    await admit(target(), org.member, m.id, org.admin.userId);
    await connect(target(), org.admin, m.id, "PA_admin");
    await joinFails(target(), org.guest, m.id, "meeting_not_admitted");
    await deny(target(), org.member, m.id, org.guest.userId);
    await settings(target(), org.member, m.id, { isLocked: true });

    const closed = await end(target(), org.member, m.id);
    expect(closed).toMatchObject({ status: "idle", endReason: null, isLocked: false, isLobbyEnabled: true });
    for (const who of [org.admin, org.owner, org.guest]) {
      expect(participant(closed, who.userId)).toMatchObject({ admissionState: "pending", isConnected: false });
    }
    expect(participant(closed, org.member.userId).admissionState).toBe("admitted");
    expect((await end(target(), org.member, m.id)).status).toBe("idle");

    await settings(target(), org.member, m.id, { isLobbyEnabled: false });
    // A new session gets a new LiveKit room, so the old room's delete job cannot hit it.
    const secondRoom = (await join(target(), org.member, m.id)).roomName;
    expect(secondRoom).not.toBe(firstRoom);
    expect(secondRoom.startsWith(`m_${m.id}_`)).toBe(true);
    expect(participant(await kick(target(), org.member, m.id, org.owner.userId), org.owner.userId).admissionState).toBe("rejected");
    const second = await end(target(), org.member, m.id);
    expect(second.status).toBe("idle");
    expect(second.participants.filter((p) => p.role !== "host").every((p) => p.admissionState === "admitted")).toBe(true);
  });
});
