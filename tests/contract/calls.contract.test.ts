// W3-7 acceptance: in-org calls (docs/calendar-meetings.md "Calls") on the noop media plane: ringing on
// every device, accept, decline, cancel, the 30 s missed timeout, DND, groups, system messages,
// missed-call notifications, GET /v1/calls/active and the lifecycle hook. Cross-org calls have their own suite.
// Written by the lead before the build.
import { expect, setDefaultTimeout, test } from "bun:test";

import {
  ACTIVE_CALL_KEYS, accept, action, activeCalls, CALL_KEYS, callEvents, getCall, isCallEvent, meetingJoin, nextCallEvent,
  PARTICIPANT_KEYS, participantOf, SNAPSHOT_KEYS, start, startCall, type Call, type CallSnapshot,
} from "./calls-fixtures.ts";
import { type Conversation, createChannel, deliverSentinel, getConversation, listAll, type Message, openDm, rows, say } from "./chat-fixtures.ts";
import { dissolve } from "./chat-w2-dissolve-actions.ts";
import { connectContacts, createExternalGroup, systemMessages } from "./chat-w2-pr3b-actions.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { enableDnd, listAllNotifications, waitForNotifications } from "./notify-fixtures.ts";
import { api, json, orgWithRoles, type Person, person } from "./org-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describeContract("calls", (target) => {
  async function dm(a: Person, b: Person): Promise<Conversation> {
    const res = await openDm(target(), a, "dm", b.userId);
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as Conversation;
  }

  async function team(size: number): Promise<{ owner: Person; people: Person[]; orgId: string }> {
    const org = await orgWithRoles(target());
    const people: Person[] = [];
    for (let i = 0; i < size - 1; i += 1) people.push(await person(target(), "member", org.orgId));
    return { owner: org.member, people, orgId: org.orgId };
  }

  async function advance(orgId: string, seconds: number, kind?: string): Promise<void> {
    await target().fixtures.advanceScheduledJobs({ orgId, advanceSeconds: seconds, ...(kind ? { kind } : {}) });
  }

  test("/v1/auth/me lists calls exactly when it lists meetings", async () => {
    const me = await person(target(), "member");
    const body = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: me.cookie }), 200);
    expect(body.capabilities).toContain("meetings");
    expect(body.capabilities).toContain("calls");
  });

  test("a DM call rings both devices of the callee; accepting on one stops the other with its clientId", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const phone = await connect(target(), org.admin);
    const laptop = await connect(target(), org.admin);

    const res = await startCall(target(), org.member, conv.id, crypto.randomUUID(), "video");
    const call = await json<Call & Record<string, unknown>>(res, 201);
    expectCamelCaseKeys(call);
    expect(Object.keys(call).sort()).toEqual(CALL_KEYS);
    expect(call).toMatchObject({
      conversationId: conv.id, mediaKind: "video", scope: "direct", state: "ringing", isRingingGroup: true,
      initiatorId: org.member.userId, answeredAt: null, endedAt: null, endReason: null, myState: "joined", isSilent: false,
    });
    expect(call.ringExpiresAt).toMatch(INSTANT);
    const ringMs = Date.parse(call.ringExpiresAt as string) - Date.parse(call.createdAt);
    expect(ringMs).toBeGreaterThanOrEqual(29_000);
    expect(ringMs).toBeLessThanOrEqual(31_000);
    for (const p of call.participants) expect(Object.keys(p).sort()).toEqual(PARTICIPANT_KEYS);
    expect(participantOf(call, org.admin.userId)?.state).toBe("ringing");

    for (const device of [phone, laptop]) {
      const ringing = await nextCallEvent<{ call: CallSnapshot; isSilent: boolean }>(device, "call.ringing", call.id);
      expect(ringing.isSilent).toBe(false);
      expect(Object.keys(ringing.call).sort()).toEqual(SNAPSHOT_KEYS);
    }

    const phoneId = crypto.randomUUID();
    const accepted = await json<Call>(await accept(target(), org.admin, call.id, phoneId), 200);
    expect(accepted).toMatchObject({ state: "active", myState: "joined" });
    expect(accepted.answeredAt).toMatch(INSTANT);

    for (const device of [phone, laptop]) {
      const stopped = await nextCallEvent(device, "call.ring_stopped", call.id);
      expect(stopped).toEqual({ callId: call.id, conversationId: conv.id, reason: "answered", answeredClientId: phoneId });
    }

    // The same device again is a no-op; another device of the same person is refused.
    expect((await json<Call>(await accept(target(), org.admin, call.id, phoneId), 200)).state).toBe("active");
    await expectErrorEnvelope(await accept(target(), org.admin, call.id, crypto.randomUUID()), "call_already_answered");
    phone.close();
    laptop.close();
  });

  test("both sides of an accepted call get a join token; the callee cannot join before accepting", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const call = await start(target(), org.member, conv.id);
    await expectErrorEnvelope(await meetingJoin(target(), org.admin, call.meetingId), "meeting_not_admitted");
    expect((await meetingJoin(target(), org.member, call.meetingId)).status).toBe(200);
    expect((await accept(target(), org.admin, call.id, crypto.randomUUID())).status).toBe(200);
    expect((await meetingJoin(target(), org.admin, call.meetingId)).status).toBe(200);
  });

  test("hanging up an answered DM call ends it once with a call_ended message carrying the duration", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const call = await start(target(), org.member, conv.id, "video");
    expect((await accept(target(), org.admin, call.id, crypto.randomUUID())).status).toBe(200);
    const ended = await json<Call>(await action(target(), org.admin, call.id, "leave"), 200);
    expect(ended).toMatchObject({ state: "ended", endReason: "completed" });
    expect((await json<Call>(await action(target(), org.member, call.id, "leave"), 200)).state).toBe("ended");

    const sys = await systemMessages(target(), org.member, conv.id);
    const callMessages = sys.filter((m) => m.system?.type === "call_ended" || m.system?.type === "call_missed");
    expect(callMessages).toHaveLength(1);
    const info = callMessages[0].system as unknown as Record<string, unknown>;
    expect(info).toMatchObject({ type: "call_ended", actorId: org.member.userId, userIds: [], mediaKind: "video" });
    expect(Number.isInteger(info.durationSeconds)).toBe(true);
    expect(info.durationSeconds as number).toBeGreaterThanOrEqual(0);
    await expectErrorEnvelope(await accept(target(), org.admin, call.id, crypto.randomUUID()), "call_ended");
  });

  test("a DND callee rings silently; after 30 s two sweepers end it missed with exactly one call_missed message", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    await enableDnd(target(), org.admin);
    const socket = await connect(target(), org.admin);
    const call = await start(target(), org.member, conv.id);

    const ringing = await nextCallEvent<{ isSilent: boolean }>(socket, "call.ringing", call.id);
    expect(ringing.isSilent).toBe(true);
    expect((await getCall(target(), org.admin, call.id)).isSilent).toBe(true);
    // The caller cannot tell DND from no answer.
    const seen = await getCall(target(), org.member, call.id);
    expect(seen.isSilent).toBe(false);
    expect(JSON.stringify(seen.participants)).not.toContain("Silent");

    await advance(org.orgId, 20, "calls.ring_timeout");
    expect((await getCall(target(), org.member, call.id)).state).toBe("ringing");
    await Promise.all([advance(org.orgId, 31, "calls.ring_timeout"), advance(org.orgId, 31, "calls.ring_timeout")]);

    const after = await getCall(target(), org.member, call.id);
    expect(after).toMatchObject({ state: "ended", endReason: "missed", answeredAt: null });
    expect(participantOf(after, org.admin.userId)?.state).toBe("missed");
    const stopped = await nextCallEvent(socket, "call.ring_stopped", call.id);
    expect(stopped).toEqual({ callId: call.id, conversationId: conv.id, reason: "missed", answeredClientId: null });

    const missed = (await systemMessages(target(), org.member, conv.id)).filter((m) => m.system?.type === "call_missed");
    expect(missed).toHaveLength(1);
    expect(missed[0].system as unknown as Record<string, unknown>).toEqual({
      type: "call_missed", actorId: org.member.userId, userIds: [], mediaKind: "audio",
    });
    expect((await getConversation(target(), org.member, conv.id)).lastMessage?.system).toMatchObject({ type: "call_missed" });
    // Row reads need the server's database; the demo transport has none.
    if (target().name === "server") {
      const rowsCount = await rows<{ n: number }>(
        "SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND kind = 'system' AND payload->>'type' = 'call_missed'",
        conv.id,
      );
      expect(rowsCount[0].n).toBe(1);
    }

    const list = await waitForNotifications(target(), org.admin, (l) => l.some((n) => n.kind === "call_missed"));
    const notes = list.filter((n) => n.kind === "call_missed");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: "calls", actorId: org.member.userId, target: { type: "conversation", id: conv.id } });
    // The system message itself never notifies through chat.
    expect(list.some((n) => n.kind === "chat_dm")).toBe(false);
    socket.close();
  });

  test("a declined DM call ends declined with one call_declined message, no call_missed and no missed-call notification", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const call = await start(target(), org.member, conv.id);
    await expectErrorEnvelope(await action(target(), org.member, call.id, "decline"), "call_not_ringing");
    const declined = await json<Call>(await action(target(), org.admin, call.id, "decline", {}), 200);
    expect(declined).toMatchObject({ state: "ended", endReason: "declined", myState: "declined" });

    const sys = await systemMessages(target(), org.member, conv.id);
    expect(sys.filter((m) => m.system?.type === "call_missed")).toHaveLength(0);
    const declinedMessages = sys.filter((m) => m.system?.type === "call_declined");
    expect(declinedMessages).toHaveLength(1);
    expect(declinedMessages[0].system as unknown as Record<string, unknown>).toEqual({
      type: "call_declined", actorId: org.member.userId, userIds: [], mediaKind: "audio",
    });
    const single = await getConversation(target(), org.member, conv.id);
    expect(single.lastMessage?.system).toMatchObject({ type: "call_declined", actorId: org.member.userId, mediaKind: "audio" });
    const listed = (await listAll(target(), org.member)).find((c) => c.id === conv.id);
    expect(listed?.lastMessage?.system).toMatchObject({ type: "call_declined", actorId: org.member.userId, mediaKind: "audio" });
    // Same-consumer sentinel: this DM makes a chat_dm notification for the admin through
    // the same consumer, later in its cursor order than the call's rows.
    await say(target(), org.member, conv.id, "sentinel");
    await waitForNotifications(target(), org.admin, (l) => l.some((n) => n.kind === "chat_dm"));
    expect((await listAllNotifications(target(), org.admin)).some((n) => n.kind === "call_missed")).toBe(false);
    await expectErrorEnvelope(await action(target(), org.admin, call.id, "decline"), "call_ended");
  });

  test("only the initiator cancels a ringing call; the callee's devices stop and get a missed call", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const socket = await connect(target(), org.admin);
    const call = await start(target(), org.member, conv.id);
    await nextCallEvent(socket, "call.ringing", call.id);
    await expectErrorEnvelope(await action(target(), org.admin, call.id, "cancel"), "permission_denied");
    const cancelled = await json<Call>(await action(target(), org.member, call.id, "cancel"), 200);
    expect(cancelled).toMatchObject({ state: "ended", endReason: "cancelled" });
    expect(await nextCallEvent(socket, "call.ring_stopped", call.id)).toMatchObject({ reason: "cancelled", answeredClientId: null });
    await waitForNotifications(target(), org.admin, (l) => l.some((n) => n.kind === "call_missed"));
    await expectErrorEnvelope(await action(target(), org.member, call.id, "cancel"), "call_ended");
    socket.close();
  });

  test("a second caller joins the live call instead of starting another", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const first = await start(target(), org.member, conv.id);
    const res = await startCall(target(), org.admin, conv.id);
    const second = await json<Call>(res, 200);
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ state: "active", myState: "joined" });
  });

  test("a group of 12 rings every other member; one accept leaves the rest ringing until 30 s", async () => {
    const { owner, people, orgId } = await team(12);
    const room = await createChannel(target(), owner, people.map((p) => p.userId));
    const sockets = await Promise.all(people.slice(0, 2).map((p) => connect(target(), p)));
    const call = await start(target(), owner, room.id);
    expect(call).toMatchObject({ scope: "group", state: "ringing", isRingingGroup: true });
    expect(call.participants.filter((p) => p.state === "ringing")).toHaveLength(11);
    for (const s of sockets) await nextCallEvent(s, "call.ringing", call.id);

    expect((await accept(target(), people[0], call.id, crypto.randomUUID())).status).toBe(200);
    expect((await getCall(target(), owner, call.id)).state).toBe("active");
    await advance(orgId, 31, "calls.ring_timeout");
    const after = await getCall(target(), owner, call.id);
    expect(after.state).toBe("active");
    expect(participantOf(after, people[1].userId)?.state).toBe("missed");
    expect(await nextCallEvent(sockets[1], "call.ring_stopped", call.id)).toMatchObject({ reason: "missed" });
    for (const s of sockets) s.close();
  });

  test("a group of 13 does not ring: the call starts active with a card, a banner and an active list entry", async () => {
    const { owner, people } = await team(13);
    const room = await createChannel(target(), owner, people.map((p) => p.userId));
    const socket = await connect(target(), people[0]);
    const call = await start(target(), owner, room.id);
    expect(call).toMatchObject({ scope: "group", state: "active", isRingingGroup: false, ringExpiresAt: null });
    expect(call.answeredAt).toMatch(INSTANT);
    expect(call.participants.map((p) => p.userId)).toEqual([owner.userId]);
    await nextCallEvent(socket, "call.updated", call.id);
    await deliverSentinel(target(), people[0], socket);
    expect(callEvents(socket, "call.ringing")).toHaveLength(0);

    const page = await json<{ data: Message[] }>(
      await api(target(), "GET", `/v1/conversations/${room.id}/messages?limit=50`, { cookie: people[0].cookie }),
      200,
    );
    const card = page.data.find((m) => m.kind === "card");
    expect(card?.card).toMatchObject({ cardType: "calls.call", status: "live" });

    const conv = await getConversation(target(), people[0], room.id);
    const banner = (conv as unknown as { activeCall: Record<string, unknown> | null }).activeCall;
    expect(banner).not.toBeNull();
    expect(Object.keys(banner ?? {}).sort()).toEqual(ACTIVE_CALL_KEYS);
    expect(banner).toMatchObject({ id: call.id, state: "active", isRingingGroup: false, myState: null, isSilent: false, joinedCount: 1 });
    expect((await activeCalls(target(), people[0])).map((c) => c.id)).toEqual([call.id]);

    // A member joins from the card with accept, even with no participant row.
    expect((await json<Call>(await accept(target(), people[0], call.id, crypto.randomUUID()), 200)).myState).toBe("joined");
    socket.close();
  });

  test("activeCall and GET /v1/calls/active restore a ringing call after a reload and clear when it ends", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    expect((await getConversation(target(), org.admin, conv.id) as unknown as { activeCall: unknown }).activeCall).toBeNull();
    const call = await start(target(), org.member, conv.id);
    const listed = await activeCalls(target(), org.admin);
    expect(listed.map((c) => c.id)).toEqual([call.id]);
    expect(listed[0]).toMatchObject({ myState: "ringing", state: "ringing" });
    const banner = (await getConversation(target(), org.admin, conv.id) as unknown as { activeCall: { myState: string } }).activeCall;
    expect(banner.myState).toBe("ringing");
    expect((await activeCalls(target(), org.owner)).length).toBe(0);
    expect((await action(target(), org.member, call.id, "cancel")).status).toBe(200);
    expect(await activeCalls(target(), org.admin)).toEqual([]);
    expect((await getConversation(target(), org.admin, conv.id) as unknown as { activeCall: unknown }).activeCall).toBeNull();
  });

  test("cross-org conversations start a call (the cross-org rules are in calls.crossOrg)", async () => {
    const a = await person(target(), "member", await target().fixtures.createOrg());
    const b = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), a, b);
    const ext = await openDm(target(), a, "ext_dm", b.userId);
    expect([200, 201]).toContain(ext.status);
    const extConv = (await ext.json()) as Conversation;
    expect((await start(target(), a, extConv.id)).scope).toBe("direct");

    const colleague = await person(target(), "member", a.orgId);
    const group = await json<Conversation>(await createExternalGroup(target(), a, [colleague.userId, b.userId]), 201);
    expect((await start(target(), a, group.id)).scope).toBe("group");
    if (target().name === "server") {
      expect(await rows("SELECT id FROM calls WHERE conversation_id IN ($1, $2)", extConv.id, group.id)).toHaveLength(2);
    }
  });

  test("guests, outsiders and bad bodies are answered before any call is read", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member");
    const conv = await dm(org.member, org.admin);
    // A guest is refused before the body is read, even a malformed one.
    await expectErrorEnvelope(await api(target(), "POST", "/v1/calls", { cookie: org.guest.cookie, body: { nope: 1 } }), "permission_denied");
    await expectErrorEnvelope(await startCall(target(), outsider, conv.id), "not_found");
    const bad: Record<string, unknown>[] = [
      { conversationId: conv.id, mediaKind: "screen", clientId: crypto.randomUUID() },
      { conversationId: conv.id, mediaKind: "audio", clientId: "00000000-0000-0000-0000-000000000000" },
      { conversationId: conv.id, mediaKind: "audio" },
      { conversationId: conv.id, mediaKind: "audio", clientId: crypto.randomUUID(), extra: true },
    ];
    for (const body of bad) {
      await expectErrorEnvelope(await api(target(), "POST", "/v1/calls", { cookie: org.member.cookie, body }), "invalid_request");
    }
    const call = await start(target(), org.member, conv.id);
    for (const who of [outsider, org.owner]) {
      await expectErrorEnvelope(await api(target(), "GET", `/v1/calls/${call.id}`, { cookie: who.cookie }), "not_found");
      await expectErrorEnvelope(await accept(target(), who, call.id, crypto.randomUUID()), "not_found");
      await expectErrorEnvelope(await action(target(), who, call.id, "cancel"), "not_found");
    }
    await expectErrorEnvelope(await api(target(), "GET", "/v1/calls/not-a-uuid", { cookie: org.member.cookie }), "invalid_request");
    // The meetings host controls do not act on a call's meeting.
    await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${call.meetingId}/end`, { cookie: org.member.cookie, body: {} }), "conflict");
  });

  test("removing a member revokes their call access and join; dissolving ends the call with no message", async () => {
    const { owner, people } = await team(4);
    const room = await createChannel(target(), owner, people.map((p) => p.userId));
    const call = await start(target(), owner, room.id);
    const [kept, removed] = people;
    expect((await accept(target(), kept, call.id, crypto.randomUUID())).status).toBe(200);
    expect((await accept(target(), removed, call.id, crypto.randomUUID())).status).toBe(200);
    const removedSocket = await connect(target(), removed);

    const res = await api(target(), "DELETE", `/v1/conversations/${room.id}/members/${removed.userId}`, { cookie: owner.cookie });
    expect(res.status).toBe(204);
    // The accepts' own call.updated events may still reach this socket first, so wait for the revoke.
    const revokedFrame = await removedSocket.next((frame) => {
      if (!isCallEvent("call.updated", call.id)(frame)) return false;
      const data = (frame.event as { data: { call: CallSnapshot } }).data;
      return participantOf(data.call, removed.userId)?.state === "revoked";
    }, 5000);
    const updated = (revokedFrame.event as { data: { call: CallSnapshot } }).data;
    expect(participantOf(updated.call, removed.userId)?.state).toBe("revoked");
    await expectErrorEnvelope(await meetingJoin(target(), removed, call.meetingId), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/calls/${call.id}`, { cookie: removed.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/meetings/${call.meetingId}`, { cookie: removed.cookie }), "not_found");
    expect((await getCall(target(), owner, call.id)).state).toBe("active");

    expect((await dissolve(target(), owner, room.id, {})).status).toBe(204);
    if (target().name === "server") {
      const [row] = await rows<{ state: string; end_reason: string }>("SELECT state, end_reason FROM calls WHERE id = $1", call.id);
      expect(row).toEqual({ state: "ended", end_reason: "conversation_closed" });
      const calls = await rows<{ n: number }>(
        "SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND kind = 'system' AND payload->>'type' IN ('call_ended', 'call_missed')",
        room.id,
      );
      expect(calls[0].n).toBe(0);
    }
    removedSocket.close();
  });

  test("archiving a group ends its live call without a message; a 1:1 call of the same people still works", async () => {
    const { owner, people } = await team(3);
    const room = await createChannel(target(), owner, people.map((p) => p.userId));
    const call = await start(target(), owner, room.id);
    expect((await api(target(), "POST", `/v1/conversations/${room.id}/archive`, { cookie: owner.cookie })).status).toBe(204);
    if (target().name === "server") {
      const [row] = await rows<{ state: string; end_reason: string }>("SELECT state, end_reason FROM calls WHERE id = $1", call.id);
      expect(row).toEqual({ state: "ended", end_reason: "conversation_closed" });
    }
    await expectErrorEnvelope(await startCall(target(), owner, room.id), "conversation_archived");
    expect((await systemMessages(target(), owner, room.id)).some((m) => String(m.system?.type).startsWith("call_"))).toBe(false);
    const direct = await dm(owner, people[0]);
    await say(target(), owner, direct.id, "Archived the launch room; call me here.");
    expect((await start(target(), owner, direct.id)).state).toBe("ringing");
  });
});
