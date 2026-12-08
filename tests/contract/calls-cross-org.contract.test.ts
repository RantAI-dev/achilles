// Acceptance: cross-org calls (docs/calendar-meetings.md "Cross-org calls") on the noop media plane:
// an ext_dm call between two orgs, blocked and deactivated peers, block and deactivation while a call rings or
// is live, external groups across orgs, and what each org may read about the other side.
// Written by the lead before the build.
import { expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";

import {
  accept, action, activeCalls, CALL_KEYS, callEvents, getCall, meetingJoin, nextCallEvent, PARTICIPANT_KEYS,
  participantOf, start, startCall, type Call, type CallSnapshot,
} from "./calls-fixtures.ts";
import { type Conversation, contactRowId, getConversation, openDm, outboxSettled, rows } from "./chat-fixtures.ts";
import { connectContacts, createExternalGroup, revokeContact, systemMessages } from "./chat-w2-pr3b-actions.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { LIVEKIT_SECRET } from "./meetings-fixtures.ts";
import { enableDnd, listAllNotifications, settle, waitForNotifications } from "./notify-fixtures.ts";
import { api, deactivateInDb, json, orgWithRoles, type Person } from "./org-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

type Org = Awaited<ReturnType<typeof orgWithRoles>>;

function tokenMetadata(token: string): Record<string, unknown> {
  const [h, c, s] = token.split(".");
  expect(s).toBe(createHmac("sha256", LIVEKIT_SECRET).update(`${h}.${c}`).digest("base64url"));
  const claims = JSON.parse(Buffer.from(c, "base64url").toString()) as { metadata: string };
  return JSON.parse(claims.metadata) as Record<string, unknown>;
}

describeContract("calls.crossOrg", (target) => {
  /** Two orgs with every role, and an accepted external contact between their members. */
  async function twoOrgs(): Promise<{ orgA: Org; orgB: Org; a: Person; b: Person }> {
    const [orgA, orgB] = await Promise.all([orgWithRoles(target()), orgWithRoles(target())]);
    await connectContacts(target(), orgA.member, orgB.member);
    return { orgA, orgB, a: orgA.member, b: orgB.member };
  }

  async function extDm(a: Person, b: Person): Promise<Conversation> {
    const res = await openDm(target(), a, "ext_dm", b.userId);
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as Conversation;
  }

  async function block(who: Person, peer: Person): Promise<void> {
    const res = await api(target(), "POST", `/v1/contacts/external/${await contactRowId(target(), who, peer)}/block`, { cookie: who.cookie });
    expect(res.status).toBeLessThan(300);
  }

  /** Marks `who`'s contact row for `peer` blocked behind the API, so no hook runs and the call stays as it was. */
  async function blockInDb(who: Person, peer: Person): Promise<void> {
    await target().fixtures.setContactStatus(who.orgId, who.userId, peer.userId, "blocked");
  }

  /** Row reads need the server's database; the demo transport has none. Every API assertion runs on both. */
  const onServer = () => target().name === "server";

  async function runJobs(orgIds: string[], kind: string): Promise<void> {
    for (const orgId of orgIds) await target().fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 0, kind });
  }

  async function callMessages(who: Person, conversationId: string) {
    const sys = await systemMessages(target(), who, conversationId);
    return sys.filter((m) => m.system?.type === "call_ended" || m.system?.type === "call_missed");
  }

  test("an ext_dm call between two orgs rings, is accepted, and writes one system message both sides see", async () => {
    const { a, b } = await twoOrgs();
    const conv = await extDm(a, b);
    const phone = await connect(target(), b);

    const call = await start(target(), a, conv.id, "video");
    expect(call).toMatchObject({ conversationId: conv.id, scope: "direct", state: "ringing", isRingingGroup: true, myState: "joined" });
    expect(participantOf(call, b.userId)?.state).toBe("ringing");

    const ringing = await nextCallEvent<{ call: CallSnapshot; isSilent: boolean }>(phone, "call.ringing", call.id);
    expect(ringing.isSilent).toBe(false);
    expect(ringing.call.initiatorId).toBe(a.userId);

    const accepted = await json<Call>(await accept(target(), b, call.id, crypto.randomUUID()), 200);
    expect(accepted).toMatchObject({ state: "active", myState: "joined" });

    // Both sides get a token for the same room, and LiveKit metadata names no org.
    for (const who of [a, b]) {
      const join = await json<{ token: string; roomName: string }>(await meetingJoin(target(), who, call.meetingId), 200);
      expect(tokenMetadata(join.token)).toEqual({ meetingId: call.meetingId, userId: who.userId });
    }

    expect((await json<Call>(await action(target(), b, call.id, "leave"), 200)).state).toBe("ended");
    const ended = await getCall(target(), a, call.id);
    expect(ended).toMatchObject({ state: "ended", endReason: "completed" });

    const seenByA = await callMessages(a, conv.id);
    const seenByB = await callMessages(b, conv.id);
    expect(seenByA).toHaveLength(1);
    expect(seenByB.map((m) => m.id)).toEqual(seenByA.map((m) => m.id));
    expect(seenByA[0].system).toMatchObject({ type: "call_ended", actorId: a.userId, mediaKind: "video" });
    if (onServer()) {
      expect(await rows("SELECT id FROM messages WHERE conversation_id = $1 AND kind = 'system'", conv.id)).toHaveLength(1);
    }
    phone.close();
  });

  test("a blocked peer gets permission_denied and a deactivated peer gets conflict, and no call is written", async () => {
    // Blocked, from either side of the pair.
    const blocked = await twoOrgs();
    const blockedConv = await extDm(blocked.a, blocked.b);
    await block(blocked.b, blocked.a);
    await expectErrorEnvelope(await startCall(target(), blocked.a, blockedConv.id), "permission_denied");
    await expectErrorEnvelope(await startCall(target(), blocked.b, blockedConv.id), "permission_denied");

    // Deactivated peer, contact still accepted.
    const gone = await twoOrgs();
    const goneConv = await extDm(gone.a, gone.b);
    await deactivateInDb(target(), gone.orgB.orgId, gone.b.userId);
    await expectErrorEnvelope(await startCall(target(), gone.a, goneConv.id), "conflict");

    // Both at once: the contact check answers first.
    const both = await twoOrgs();
    const bothConv = await extDm(both.a, both.b);
    await block(both.b, both.a);
    await deactivateInDb(target(), both.orgB.orgId, both.b.userId);
    await expectErrorEnvelope(await startCall(target(), both.a, bothConv.id), "permission_denied");

    if (onServer()) {
      expect(await rows("SELECT id FROM calls WHERE conversation_id IN ($1, $2, $3)", blockedConv.id, goneConv.id, bothConv.id)).toEqual([]);
    }
    for (const [who, convId] of [[blocked.a, blockedConv.id], [gone.a, goneConv.id], [both.a, bothConv.id]] as const) {
      const banner = (await getConversation(target(), who, convId) as unknown as { activeCall: unknown }).activeCall;
      expect(banner).toBeNull();
    }
  });

  test("accept and join re-check the ext_dm pair", async () => {
    const ringing = await twoOrgs();
    const conv = await extDm(ringing.a, ringing.b);
    const call = await start(target(), ringing.a, conv.id);
    await blockInDb(ringing.b, ringing.a);
    await expectErrorEnvelope(await accept(target(), ringing.b, call.id, crypto.randomUUID()), "permission_denied");
    expect(participantOf(await getCall(target(), ringing.a, call.id), ringing.b.userId)?.state).toBe("ringing");

    const live = await twoOrgs();
    const liveConv = await extDm(live.a, live.b);
    const liveCall = await start(target(), live.a, liveConv.id);
    expect((await accept(target(), live.b, liveCall.id, crypto.randomUUID())).status).toBe(200);
    await blockInDb(live.a, live.b);
    await expectErrorEnvelope(await meetingJoin(target(), live.b, liveCall.meetingId), "permission_denied");

    const gone = await twoOrgs();
    const goneConv = await extDm(gone.a, gone.b);
    const goneCall = await start(target(), gone.a, goneConv.id);
    expect((await accept(target(), gone.b, goneCall.id, crypto.randomUUID())).status).toBe(200);
    await deactivateInDb(target(), gone.orgB.orgId, gone.b.userId);
    await expectErrorEnvelope(await meetingJoin(target(), gone.a, goneCall.meetingId), "conflict");
  });

  test("blocking or removing the contact ends the ext_dm call with conversation_closed and no message", async () => {
    const ringing = await twoOrgs();
    const conv = await extDm(ringing.a, ringing.b);
    const phone = await connect(target(), ringing.b);
    const call = await start(target(), ringing.a, conv.id);
    await nextCallEvent(phone, "call.ringing", call.id);
    await block(ringing.b, ringing.a);
    await runJobs([ringing.orgA.orgId, ringing.orgB.orgId], "calls.contact_closed");
    expect(await getCall(target(), ringing.a, call.id)).toMatchObject({ state: "ended", endReason: "conversation_closed" });
    expect(await nextCallEvent<{ reason: string }>(phone, "call.ring_stopped", call.id)).toMatchObject({ callId: call.id });
    expect(await callMessages(ringing.a, conv.id)).toEqual([]);
    await settle(target());
    expect((await listAllNotifications(target(), ringing.b)).filter((n) => n.kind === "call_missed")).toEqual([]);
    phone.close();

    const live = await twoOrgs();
    const liveConv = await extDm(live.a, live.b);
    const liveCall = await start(target(), live.a, liveConv.id);
    expect((await accept(target(), live.b, liveCall.id, crypto.randomUUID())).status).toBe(200);
    expect((await revokeContact(target(), live.a, await contactRowId(target(), live.a, live.b))).status).toBe(204);
    await runJobs([live.orgA.orgId, live.orgB.orgId], "calls.contact_closed");
    expect(await getCall(target(), live.b, liveCall.id)).toMatchObject({ state: "ended", endReason: "conversation_closed" });
    expect(await callMessages(live.b, liveConv.id)).toEqual([]);
  });

  test("deactivating a member ends their ext_dm call and revokes them from a group call", async () => {
    const direct = await twoOrgs();
    const conv = await extDm(direct.a, direct.b);
    const call = await start(target(), direct.a, conv.id);
    expect((await accept(target(), direct.b, call.id, crypto.randomUUID())).status).toBe(200);
    const off = await api(target(), "POST", `/v1/admin/users/${direct.b.userId}/deactivate`, { cookie: direct.orgB.admin.cookie });
    expect([200, 204]).toContain(off.status);
    await runJobs([direct.orgA.orgId, direct.orgB.orgId], "calls.member_deactivated");
    expect(await getCall(target(), direct.a, call.id)).toMatchObject({ state: "ended", endReason: "completed" });

    const group = await twoOrgs();
    await connectContacts(target(), group.a, group.orgB.admin);
    const conversation = await json<Conversation>(
      await createExternalGroup(target(), group.a, [group.orgA.admin.userId, group.b.userId, group.orgB.admin.userId]),
      201,
    );
    const groupCall = await start(target(), group.a, conversation.id);
    expect(groupCall.isRingingGroup).toBe(true);
    const offGroup = await api(target(), "POST", `/v1/admin/users/${group.b.userId}/deactivate`, { cookie: group.orgB.admin.cookie });
    expect([200, 204]).toContain(offGroup.status);
    await runJobs([group.orgA.orgId, group.orgB.orgId], "calls.member_deactivated");
    const after = await getCall(target(), group.a, groupCall.id);
    expect(after.state).toBe("ringing");
    expect(participantOf(after, group.b.userId)?.state).toBe("revoked");
    expect(participantOf(after, group.orgB.admin.userId)?.state).toBe("ringing");
  });

  test("an external group rings members of both orgs, with DND from each callee's own org, and skips a blocked member", async () => {
    const { orgA, orgB, a, b } = await twoOrgs();
    const c = orgB.admin;
    await connectContacts(target(), a, c);
    const colleague = orgA.admin;
    const group = await json<Conversation>(await createExternalGroup(target(), a, [colleague.userId, b.userId, c.userId]), 201);
    await block(b, a);
    await enableDnd(target(), c);
    const bSocket = await connect(target(), b);
    const cSocket = await connect(target(), c);

    const call = await start(target(), a, group.id);
    expect(call).toMatchObject({ scope: "group", state: "ringing", isRingingGroup: true });
    expect(participantOf(call, colleague.userId)?.state).toBe("ringing");
    expect(participantOf(call, c.userId)?.state).toBe("ringing");
    expect(participantOf(call, b.userId)).toBeUndefined();
    for (const p of call.participants) expect(Object.keys(p).sort()).toEqual(PARTICIPANT_KEYS);

    const ring = await nextCallEvent<{ call: CallSnapshot; isSilent: boolean }>(cSocket, "call.ringing", call.id);
    expect(ring.isSilent).toBe(true);
    expect((await getCall(target(), c, call.id)).isSilent).toBe(true);
    expect((await getCall(target(), a, call.id)).isSilent).toBe(false);
    if (onServer()) await outboxSettled(group.id);
    expect(callEvents(bSocket, "call.ringing")).toEqual([]);

    // The member who blocked the caller was not rung, but may still join the live group call.
    const joined = await startCall(target(), b, group.id);
    expect([200, 201]).toContain(joined.status);
    expect(((await joined.json()) as Call).myState).toBe("joined");
    expect((await accept(target(), c, call.id, crypto.randomUUID())).status).toBe(200);

    expect((await getCall(target(), a, call.id)).participants).toHaveLength(4);
    if (onServer()) {
      const stored = await rows<{ user_id: string; org_id: string }>(
        "SELECT user_id, org_id FROM call_participants WHERE call_id = $1", call.id,
      );
      const orgOf = new Map([[a.userId, orgA.orgId], [colleague.userId, orgA.orgId], [b.userId, orgB.orgId], [c.userId, orgB.orgId]]);
      expect(stored).toHaveLength(4);
      for (const row of stored) expect(row.org_id).toBe(orgOf.get(row.user_id) as string);
    }
    bSocket.close();
    cSocket.close();
  });

  test("every row about a person stays in their org, and each side reads only the shared fields", async () => {
    const { orgA, orgB, a, b } = await twoOrgs();
    const conv = await extDm(a, b);
    const orgOf = new Map([[a.userId, orgA.orgId], [b.userId, orgB.orgId]]);
    const orgIds = [orgA.orgId, orgB.orgId];

    // A missed call, then an answered one.
    const missed = await start(target(), a, conv.id);
    await target().fixtures.advanceScheduledJobs({ orgId: orgA.orgId, advanceSeconds: 31, kind: "calls.ring_timeout" });
    expect((await getCall(target(), a, missed.id)).endReason).toBe("missed");
    const call = await start(target(), a, conv.id);
    expect((await accept(target(), b, call.id, crypto.randomUUID())).status).toBe(200);

    if (onServer()) {
      const [meeting] = await rows<{ org_id: string | null; host_org_id: string }>(
        "SELECT org_id, host_org_id FROM meetings WHERE id = $1", call.meetingId,
      );
      expect(meeting).toEqual({ org_id: null, host_org_id: orgA.orgId });
      for (const row of await rows<{ user_id: string; org_id: string }>("SELECT user_id, org_id FROM call_participants WHERE call_id IN ($1, $2)", missed.id, call.id)) {
        expect(row.org_id).toBe(orgOf.get(row.user_id) as string);
      }
      for (const row of await rows<{ user_id: string; participant_org_id: string }>(
        "SELECT user_id, participant_org_id FROM meeting_participants WHERE meeting_id = $1", call.meetingId,
      )) {
        expect(row.participant_org_id).toBe(orgOf.get(row.user_id) as string);
      }
      const tuples = await rows<{ org_id: string; subject_id: string }>(
        "SELECT org_id, subject_id FROM permission_tuples WHERE object_type = 'meeting' AND object_id = $1", call.meetingId,
      );
      // The initiator holds #host and #participant, the callee #participant.
      expect([...new Set(tuples.map((t) => t.subject_id))].sort()).toEqual([a.userId, b.userId].sort());
      for (const t of tuples) expect(t.org_id).toBe(orgOf.get(t.subject_id) as string);
      const grants = await rows<{ org_id: string; subject: string }>(
        "SELECT org_id, metadata->>'subject' AS subject FROM audit_logs WHERE action = 'permission.granted' AND object_type = 'meeting' AND object_id = $1",
        call.meetingId,
      );
      expect(grants.length).toBeGreaterThanOrEqual(2);
      for (const g of grants) expect(g.org_id).toBe(orgOf.get(g.subject.split(":")[1]) as string);
      for (const e of await rows<{ target_org_id: string; target_user_id: string }>(
        "SELECT target_org_id, target_user_id FROM outbox_events WHERE aggregate_id = $1 AND target_user_id IS NOT NULL", conv.id,
      )) {
        expect(e.target_org_id).toBe(orgOf.get(e.target_user_id) as string);
      }
    }

    // The missed call notifies b in b's org only.
    const notes = await waitForNotifications(target(), b, (list) => list.some((n) => n.kind === "call_missed"));
    expect(notes.filter((n) => n.kind === "call_missed")).toHaveLength(1);
    if (onServer()) {
      const stored = await rows<{ org_id: string }>(
        "SELECT org_id FROM notifications WHERE recipient_id = $1 AND kind = 'call_missed'", b.userId,
      );
      expect(stored).toEqual([{ org_id: orgB.orgId }]);
    }

    // Both sides read the call and the meeting; neither read names an org.
    for (const who of [a, b]) {
      const read = await getCall(target(), who, call.id);
      expect(Object.keys(read).sort()).toEqual(CALL_KEYS);
      const meetingRes = await api(target(), "GET", `/v1/meetings/${call.meetingId}`, { cookie: who.cookie });
      expect(meetingRes.status).toBe(200);
      const text = JSON.stringify({ read, meeting: await meetingRes.json(), active: await activeCalls(target(), who) });
      for (const orgId of orgIds) expect(text).not.toContain(orgId);
      expect((await activeCalls(target(), who)).map((c) => c.id)).toEqual([call.id]);
      const banner = (await getConversation(target(), who, conv.id) as unknown as { activeCall: { id: string } | null }).activeCall;
      expect(banner?.id).toBe(call.id);
      const list = await json<{ data: { id: string }[] }>(await api(target(), "GET", "/v1/meetings?limit=50", { cookie: who.cookie }), 200);
      expect(list.data.map((m) => m.id)).toContain(call.meetingId);
    }

    // Admins of either org who are not in the conversation see nothing.
    for (const outsider of [orgA.admin, orgB.admin, orgA.owner, orgB.owner]) {
      await expectErrorEnvelope(await api(target(), "GET", `/v1/calls/${call.id}`, { cookie: outsider.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "GET", `/v1/meetings/${call.meetingId}`, { cookie: outsider.cookie }), "not_found");
      await expectErrorEnvelope(await meetingJoin(target(), outsider, call.meetingId), "not_found");
      expect(await activeCalls(target(), outsider)).toEqual([]);
    }
  });
});
