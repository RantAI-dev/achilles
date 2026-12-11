// Acceptance for adding people to an existing meeting: POST /v1/meetings/{id}/participants, run by the
// host, on both doors. The roster cap at 100 rows, call and calendar-linked meetings and the outbox rows
// are pinned in the achilles-meetings PostgreSQL tests; this suite pins what a caller sees. Written by
// the lead before the build.
import { expect, test } from "bun:test";

import { describeContract, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { create, join, type MeetingDetail, participant, read } from "./meetings-fixtures.ts";
import { listAllNotifications, unreadCount, waitForNotifications } from "./notify-fixtures.ts";
import { api, auditActions, deactivateInDb, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Conversation, deliverSentinel, openDm, say } from "./chat-fixtures.ts";
import { connect, type Frame } from "./ws-fixtures.ts";

const path = (id: string) => `/v1/meetings/${id}/participants`;

function add(target: ContractTarget, who: Person, id: string, body: unknown): Promise<Response> {
  return api(target, "POST", path(id), { cookie: who.cookie, body });
}

async function added(target: ContractTarget, who: Person, id: string, userIds: string[]): Promise<MeetingDetail> {
  return json<MeetingDetail>(await add(target, who, id, { userIds }), 200);
}

const kick = async (t: ContractTarget, host: Person, id: string, userId: string) =>
  json<MeetingDetail>(await api(t, "POST", `/v1/meetings/${id}/participants/${userId}/kick`, { cookie: host.cookie, body: {} }), 200);

function rosterFrames(frames: Frame[], meetingId: string): Frame[] {
  return frames.filter((f) => {
    if (f.type !== "event") return false;
    const ev = f.event as { type: string; data: { meetingId?: string } };
    return ev.type === "meeting.roster_changed" && ev.data.meetingId === meetingId;
  });
}

function invitedNotes<T extends { kind: string; target: { type: string; id: string } | null }>(list: T[], meetingId: string): T[] {
  return list.filter((n) => n.kind === "meeting_invited" && n.target?.id === meetingId);
}

describeContract("meetings.host", (target) => {
  test("the host adds a member: 200, the member is an admitted participant and can read and list the meeting", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Budget sign-off", participantIds: [] });
    const after = await added(target(), org.member, m.id, [org.admin.userId]);
    expect(participant(after, org.admin.userId)).toMatchObject({ role: "participant", admissionState: "admitted", isConnected: false });
    expect(after.participants).toHaveLength(2);
    expect((await read(target(), org.admin, m.id)).id).toBe(m.id);
    const list = await json<{ data: { id: string }[] }>(await api(target(), "GET", "/v1/meetings", { cookie: org.admin.cookie }), 200);
    expect(list.data.map((row) => row.id)).toContain(m.id);
  });

  test("with the lobby on, a new invitee is pending", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "scheduled", title: "Hiring panel debrief", participantIds: [], isLobbyEnabled: true });
    const after = await added(target(), org.member, m.id, [org.admin.userId]);
    expect(participant(after, org.admin.userId).admissionState).toBe("pending");
  });

  test("a participant who is not host gets 403; a member without a tuple and an outsider get 404", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "owner");
    const m = await create(target(), org.member, { kind: "instant", title: "Quarterly vendor sync", participantIds: [org.admin.userId] });
    await expectErrorEnvelope(await add(target(), org.admin, m.id, { userIds: [org.owner.userId] }), "permission_denied");
    for (const who of [org.owner, outsider]) {
      await expectErrorEnvelope(await add(target(), who, m.id, { userIds: [org.admin.userId] }), "not_found");
    }
    await expectErrorEnvelope(await add(target(), org.member, Bun.randomUUIDv7(), { userIds: [org.admin.userId] }), "not_found");
    expect((await read(target(), org.member, m.id)).participants).toHaveLength(2);
  });

  test("a user of another org, a deactivated member or an unknown id is refused at its index, and nobody is added", async () => {
    const org = await orgWithRoles(target());
    const other = await person(target(), "member");
    const m = await create(target(), org.member, { kind: "instant", title: "Warehouse rollout", participantIds: [] });
    for (const bad of [other.userId, Bun.randomUUIDv7()]) {
      const res = await add(target(), org.member, m.id, { userIds: [org.admin.userId, bad] });
      const body = await expectErrorEnvelope(res, "invalid_request");
      expect(JSON.stringify(body)).toContain("/userIds/1");
    }
    await deactivateInDb(target(), org.orgId, org.owner.userId);
    await expectErrorEnvelope(await add(target(), org.member, m.id, { userIds: [org.owner.userId] }), "invalid_request");
    expect((await read(target(), org.member, m.id)).participants.map((p) => p.userId)).toEqual([org.member.userId]);
  });

  test("a guest of the same org can be added and can then read the meeting", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Client kickoff prep", participantIds: [] });
    await expectErrorEnvelope(await api(target(), "GET", `/v1/meetings/${m.id}`, { cookie: org.guest.cookie }), "not_found");
    const after = await added(target(), org.member, m.id, [org.guest.userId]);
    expect(participant(after, org.guest.userId).role).toBe("participant");
    expect((await read(target(), org.guest, m.id)).id).toBe(m.id);
  });

  test("bad bodies are 400: missing, empty, not an array, a non-uuid, 100 ids, the host's own id, a repeated id", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Release readiness", participantIds: [] });
    const hundred = Array.from({ length: 100 }, () => Bun.randomUUIDv7());
    const bodies: unknown[] = [
      {},
      { userIds: [] },
      { userIds: org.admin.userId },
      { userIds: ["not-a-uuid"] },
      { userIds: hundred },
      { userIds: [org.member.userId] },
      { userIds: [org.admin.userId, org.admin.userId] },
    ];
    for (const body of bodies) {
      await expectErrorEnvelope(await add(target(), org.member, m.id, body), "invalid_request");
    }
    expect((await read(target(), org.member, m.id)).participants).toHaveLength(1);
  });

  test("an ended meeting refuses with meeting_ended", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Incident review", participantIds: [] });
    await json(await api(target(), "POST", `/v1/meetings/${m.id}/end`, { cookie: org.member.cookie, body: {} }), 200);
    await expectErrorEnvelope(await add(target(), org.member, m.id, { userIds: [org.admin.userId] }), "meeting_ended");
  });

  test("adding someone already invited changes nothing: 200, same roster, no second audit row or notification", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Payroll cutover", participantIds: [org.owner.userId] });
    const first = await added(target(), org.member, m.id, [org.admin.userId]);
    await waitForNotifications(target(), org.admin, (l) => invitedNotes(l, m.id).length === 1);
    const auditBefore = (await auditActions(target(), org.orgId)).filter((a) => a === "meeting.participants_added").length;
    expect(auditBefore).toBe(1);

    const again = await added(target(), org.member, m.id, [org.admin.userId, org.owner.userId]);
    expect(again.participants).toEqual(first.participants);
    // Same-consumer sentinel: a DM to the owner makes a notification through the same
    // consumer, later in its cursor order than the add above.
    const ownerDm = await json<Conversation>(await openDm(target(), org.member, "dm", org.owner.userId), 201);
    await say(target(), org.member, ownerDm.id, "sentinel");
    await waitForNotifications(target(), org.owner, (l) => l.some((n) => n.kind === "chat_dm"));
    expect((await auditActions(target(), org.orgId)).filter((a) => a === "meeting.participants_added")).toHaveLength(1);
    expect(invitedNotes(await listAllNotifications(target(), org.admin), m.id)).toHaveLength(1);
    // The create-time invitee was never "added" by this route, so it gets no invite notification.
    expect(invitedNotes(await listAllNotifications(target(), org.owner), m.id)).toHaveLength(0);
  });

  test("each invitee gets one meeting_invited notification; the host gets none; after a kick it reads as restricted", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Design critique", participantIds: [] });
    const before = await unreadCount(target(), org.admin);
    await added(target(), org.member, m.id, [org.admin.userId, org.guest.userId]);

    let adminNoteId = "";
    for (const who of [org.admin, org.guest]) {
      const list = await waitForNotifications(target(), who, (l) => invitedNotes(l, m.id).length === 1);
      if (who === org.admin) adminNoteId = invitedNotes(list, m.id)[0].id;
      expect(invitedNotes(list, m.id)[0]).toMatchObject({
        source: "calls",
        actorId: org.member.userId,
        target: { type: "meeting", id: m.id },
        isRestricted: false,
        isRead: false,
      });
    }
    expect(await unreadCount(target(), org.admin)).toBe(before + 1);
    expect(invitedNotes(await listAllNotifications(target(), org.member), m.id)).toHaveLength(0);
    expect((await auditActions(target(), org.orgId)).filter((a) => a === "meeting.participants_added")).toHaveLength(1);

    await join(target(), org.member, m.id);
    await kick(target(), org.member, m.id, org.admin.userId);
    // A restricted row hides its target, so it is found by id.
    const afterKick = (await listAllNotifications(target(), org.admin)).filter((n) => n.id === adminNoteId);
    expect(afterKick).toHaveLength(1);
    expect(afterKick[0]).toMatchObject({ isRestricted: true, target: null });
  });

  test("a kicked person added again is let back in and notified again", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Sprint planning", participantIds: [org.admin.userId] });
    await join(target(), org.member, m.id);
    expect(participant(await kick(target(), org.member, m.id, org.admin.userId), org.admin.userId).admissionState).toBe("rejected");
    const after = await added(target(), org.member, m.id, [org.admin.userId]);
    expect(participant(after, org.admin.userId).admissionState).toBe("admitted");
    expect(after.participants).toHaveLength(2);
    // Invited at create time, so the only meeting_invited row is the one this re-invite wrote.
    const list = await waitForNotifications(target(), org.admin, (l) => invitedNotes(l, m.id).length === 1);
    expect(invitedNotes(list, m.id)[0]).toMatchObject({ actorId: org.member.userId, isRestricted: false });
    expect((await join(target(), org.admin, m.id)).roomName).toBeTruthy();
  });

  test("other participants and the invitee get one meeting.roster_changed frame; a no-op add sends none", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, { kind: "instant", title: "Onboarding handover", participantIds: [org.admin.userId] });
    const hostSocket = await connect(target(), org.member);
    const peerSocket = await connect(target(), org.admin);
    const inviteeSocket = await connect(target(), org.owner);
    try {
      await added(target(), org.member, m.id, [org.owner.userId]);
      for (const socket of [peerSocket, inviteeSocket]) {
        const frame = await socket.next((f) => rosterFrames([f], m.id).length === 1, 8000);
        expect((frame.event as { data: unknown }).data).toEqual({ meetingId: m.id });
      }
      await added(target(), org.member, m.id, [org.owner.userId]);
      await deliverSentinel(target(), org.member, hostSocket);
      await deliverSentinel(target(), org.admin, peerSocket);
      await deliverSentinel(target(), org.owner, inviteeSocket);
      // next() removed the one frame each socket got, so a no-op add leaves none behind.
      expect(rosterFrames(peerSocket.frames, m.id)).toHaveLength(0);
      expect(rosterFrames(inviteeSocket.frames, m.id)).toHaveLength(0);
      expect(rosterFrames(hostSocket.frames, m.id)).toHaveLength(0);
    } finally {
      hostSocket.close();
      peerSocket.close();
      inviteeSocket.close();
    }
  });
});
