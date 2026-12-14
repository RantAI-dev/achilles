// Contract tests for meeting chat: POST check order, responses, replay, chat switch, and isolation.
import { expect, setDefaultTimeout, test } from "bun:test";

import { startCall, type Call } from "./calls-fixtures.ts";
import { createChannel, deliverSentinel, openDm, say } from "./chat-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import {
  listMsgs, MESSAGE_KEYS, nextMeetingEvent, patchMeeting, postHostAction, postMeetingMsg, sendMsg,
} from "./meetings-chat-helpers.ts";
import { create, join } from "./meetings-fixtures.ts";
import { api, auditActions, json, orgWithRoles, person } from "./org-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("meetings", (target) => {
  test("POST check order: 401, 400 id, 404, 409 call, 415/400 body+key, 409 rejected, replay, ended/not_live/not_admitted/chat_disabled", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, {
      kind: "scheduled",
      title: "Check order",
      participantIds: [org.admin.userId, org.owner.userId],
      isLobbyEnabled: true,
    });

    // 2a. No session -> 401 (even with malformed id).
    await expectErrorEnvelope(await postMeetingMsg(target(), null, "bad-id", { body: { body: "hi" } }), "unauthenticated");

    // A body over 64 KiB -> 413 before the id, the participant row and the content type.
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.guest, "not-a-uuid", { rawBody: "x".repeat(70_000), contentType: "text/plain" }),
      "payload_too_large",
    );

    // 2b. Malformed id -> 400 invalid_request with field id on both POST and GET.
    const badPostId = await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, "not-a-uuid", { body: { body: "hi" } }),
      "invalid_request",
    );
    expect((badPostId.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["id", "invalid_format"]]);
    const badGetId = await expectErrorEnvelope(
      await api(target(), "GET", "/v1/meetings/not-a-uuid/messages", { cookie: org.member.cookie }),
      "invalid_request",
    );
    expect((badGetId.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["id", "invalid_format"]]);

    // 3a. Non-participant beats 415 / 400 body validation.
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.guest, m.id, { rawBody: "not json", contentType: "text/plain", key: null }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/meetings/${m.id}/messages?limit=-1`, { cookie: org.guest.cookie }),
      "not_found",
    );

    // 3b. Call meeting participant beats 415 on POST, and GET returns 409 conflict; call carries isChatEnabled: true.
    const dmRes = await openDm(target(), org.member, "dm", org.admin.userId);
    expect([200, 201]).toContain(dmRes.status);
    const dm = (await dmRes.json()) as { id: string };
    const call = await json<Call>(
      await startCall(target(), org.member, dm.id, crypto.randomUUID(), "audio"),
      201,
    );
    const callDetail = await json<Record<string, unknown>>(
      await api(target(), "GET", `/v1/meetings/${call.meetingId}`, { cookie: org.member.cookie }),
      200,
    );
    expect(callDetail.isChatEnabled).toBe(true);
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, call.meetingId, { rawBody: "x", contentType: "text/plain", key: null }),
      "conflict",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/meetings/${call.meetingId}/messages`, { cookie: org.member.cookie }),
      "conflict",
    );

    // 4. Body and Idempotency-Key validation (even while meeting is idle).
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { rawBody: "plain", contentType: "text/plain" }),
      "unsupported_media_type",
    );
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { rawBody: "{bad" }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { body: { body: "hi", extra: 1 } }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { body: { body: 123 } }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { body: {} }),
      "invalid_request",
    );

    const bothBad = await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { body: { body: "   " }, key: null }),
      "invalid_request",
    );
    expect(
      (bothBad.error.errors ?? []).map((e) => [e.field, e.code]).sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([["/body", "required"], ["Idempotency-Key", "invalid"]]);

    const tooLong = await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { body: { body: "x".repeat(4001) } }),
      "invalid_request",
    );
    expect((tooLong.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["/body", "too_long"]]);

    const badCtrl = await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, m.id, { body: { body: "a\u0007b" } }),
      "invalid_request",
    );
    expect((badCtrl.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["/body", "invalid"]]);

    for (const badKey of ["sys.reserved", "bad key!"]) {
      const keyErr = await expectErrorEnvelope(
        await postMeetingMsg(target(), org.member, m.id, { body: { body: "ok" }, key: badKey }),
        "invalid_request",
      );
      expect((keyErr.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["Idempotency-Key", "invalid"]]);
    }

    // 7 (idle) before 8 (not admitted) and 9 (chat disabled): idle meeting returns meeting_not_live.
    await patchMeeting(target(), org.member, m.id, { isChatEnabled: false });
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, m.id, { body: { body: "early" } }),
      "meeting_not_live",
    );

    // Start live session.
    await join(target(), org.member, m.id);

    // 8 (not admitted) before 9 (chat disabled): pending and waiting get meeting_not_admitted.
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, m.id, { body: { body: "pending" } }),
      "meeting_not_admitted",
    );
    await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m.id}/join`, { cookie: org.admin.cookie, body: {} }), "meeting_not_admitted");
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, m.id, { body: { body: "waiting" } }),
      "meeting_not_admitted",
    );

    // 9. Admitted participant while switch is off -> meeting_chat_disabled; host bypasses switch.
    await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.admin.userId}/admit`);
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, m.id, { body: { body: "blocked" } }),
      "meeting_chat_disabled",
    );
    const hostMsg = await sendMsg(target(), org.member, m.id, "  line1\n\tline2  ");
    expect(hostMsg.body).toBe("line1\n\tline2");
    expect(hostMsg.sessionNumber).toBe(1);
    expect(hostMsg.seq).toBe(1);

    // Turn chat back on, admin sends with a known key, then deny owner and kick admin.
    await patchMeeting(target(), org.member, m.id, { isChatEnabled: true });
    const adminKey = "admin-msg-1";
    const adminMsg = await sendMsg(target(), org.admin, m.id, "admin hi", adminKey);
    expect(adminMsg.seq).toBe(2);

    // 5. Rejected beats replay and ended: kick admin and deny owner.
    await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.admin.userId}/kick`);
    await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/deny`);
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, m.id, { body: { body: "admin hi" }, key: adminKey }),
      "meeting_rejected",
    );
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.owner, m.id, { body: { body: "denied" } }),
      "meeting_rejected",
    );

    // Instant meeting ended: check 7 (ended) before 8/9, and 6 (replay) before 7 (ended).
    const inst = await create(target(), org.member, {
      kind: "instant",
      title: "Instant end order",
      participantIds: [org.admin.userId],
      isLobbyEnabled: true,
    });
    await join(target(), org.member, inst.id);
    await patchMeeting(target(), org.member, inst.id, { isChatEnabled: false });
    const hostInst = await sendMsg(target(), org.member, inst.id, "closing note", "host-inst-1");
    await postHostAction(target(), org.member, `/v1/meetings/${inst.id}/end`);

    // 6 (replay/conflict) before 7 (ended): host replays with same text -> 201; different text -> 409 conflict.
    const replayed = await sendMsg(target(), org.member, inst.id, "  closing note  ", "host-inst-1");
    expect(replayed).toEqual(hostInst);
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, inst.id, { body: { body: "other" }, key: "host-inst-1" }),
      "conflict",
    );

    // 7 (ended) beats 8 (not admitted) and 9 (chat disabled).
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, inst.id, { body: { body: "after end" } }),
      "meeting_ended",
    );
  });

  test("replay returns the stored message with no second frame, also after end; conflict on changed text", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, {
      kind: "instant",
      title: "Replay test",
      participantIds: [org.admin.userId],
    });
    await join(target(), org.member, m.id);
    const hostSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);

    try {
      const msg1 = await sendMsg(target(), org.member, m.id, "  Hello world  ", "k-replay");
      for (const sock of [hostSock, adminSock]) {
        const frame = await nextMeetingEvent<{ meetingId: string; message: Record<string, unknown> }>(
          sock,
          "meeting.message_created",
          m.id,
        );
        expect(Object.keys(frame).sort()).toEqual(["meetingId", "message"]);
        expect(Object.keys(frame.message).sort()).toEqual(MESSAGE_KEYS);
        expect(frame.message).toEqual(msg1 as unknown as Record<string, unknown>);
      }

      // Replay while live and with switch off -> same message, no second frame.
      await patchMeeting(target(), org.member, m.id, { isChatEnabled: false });
      const replayLive = await sendMsg(target(), org.member, m.id, "Hello world", "k-replay");
      expect(replayLive).toEqual(msg1);
      await expectErrorEnvelope(
        await postMeetingMsg(target(), org.member, m.id, { body: { body: "Changed" }, key: "k-replay" }),
        "conflict",
      );

      // End meeting, replay again, then prove via a chat sentinel that no duplicate frame arrived.
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/end`);
      const replayEnded = await sendMsg(target(), org.member, m.id, "Hello world", "k-replay");
      expect(replayEnded).toEqual(msg1);

      await deliverSentinel(target(), org.member, hostSock);
      await deliverSentinel(target(), org.admin, adminSock);
      const dupes = hostSock.frames.filter(
        (f) => f.type === "event" && (f.event as { type?: string }).type === "meeting.message_created",
      );
      expect(dupes).toHaveLength(0);
    } finally {
      hostSock.close();
      adminSock.close();
    }
  });

  test("isChatEnabled switch: host only, blocks others, reading goes on, persists across sessions, repeat sends no frame", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, {
      kind: "scheduled",
      title: "Switch test",
      participantIds: [org.admin.userId, org.owner.userId],
    });
    expect(m.isChatEnabled).toBe(true);

    // Only host changes it; validation matches isLocked/isLobbyEnabled.
    await expectErrorEnvelope(
      await api(target(), "PATCH", `/v1/meetings/${m.id}`, { cookie: org.admin.cookie, body: { isChatEnabled: false } }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "PATCH", `/v1/meetings/${m.id}`, { cookie: org.guest.cookie, body: { isChatEnabled: false } }),
      "not_found",
    );
    const nullErr = await expectErrorEnvelope(
      await api(target(), "PATCH", `/v1/meetings/${m.id}`, { cookie: org.member.cookie, body: { isChatEnabled: null } }),
      "invalid_request",
    );
    expect((nullErr.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["/isChatEnabled", "null_not_allowed"]]);
    const typeErr = await expectErrorEnvelope(
      await api(target(), "PATCH", `/v1/meetings/${m.id}`, { cookie: org.member.cookie, body: { isChatEnabled: "no" } }),
      "invalid_request",
    );
    expect((typeErr.error.errors ?? []).map((e) => [e.field, e.code])).toEqual([["/isChatEnabled", "invalid_type"]]);

    const hostSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);
    const ownerSock = await connect(target(), org.owner);

    try {
      await join(target(), org.member, m.id);
      await sendMsg(target(), org.admin, m.id, "before off");
      await nextMeetingEvent(adminSock, "meeting.message_created", m.id);
      await nextMeetingEvent(hostSock, "meeting.message_created", m.id);
      await nextMeetingEvent(ownerSock, "meeting.message_created", m.id);

      // Kick owner so we also verify rejected rows still receive meeting.settings_changed.
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/kick`);

      const off = await patchMeeting(target(), org.member, m.id, { isChatEnabled: false });
      expect(off.isChatEnabled).toBe(false);
      for (const sock of [hostSock, adminSock, ownerSock]) {
        const evt = await nextMeetingEvent<{ meetingId: string; isChatEnabled: boolean }>(
          sock,
          "meeting.settings_changed",
          m.id,
        );
        expect(Object.keys(evt).sort()).toEqual(["isChatEnabled", "meetingId"]);
        expect(evt).toEqual({ meetingId: m.id, isChatEnabled: false });
      }

      // Repeat false -> 200, no frame.
      const repeat = await patchMeeting(target(), org.member, m.id, { isChatEnabled: false });
      expect(repeat.isChatEnabled).toBe(false);
      const switched = (await auditActions(target(), org.orgId)).filter((a) => a === "meeting.chat_setting_changed");
      expect(switched).toHaveLength(1);
      await deliverSentinel(target(), org.admin, adminSock);
      expect(
        adminSock.frames.filter(
          (f) => f.type === "event" && (f.event as { type?: string }).type === "meeting.settings_changed",
        ),
      ).toHaveLength(0);

      // Non-host blocked on POST, host still sends, reading works.
      await expectErrorEnvelope(
        await postMeetingMsg(target(), org.admin, m.id, { body: { body: "blocked" } }),
        "meeting_chat_disabled",
      );
      const hostNote = await sendMsg(target(), org.member, m.id, "host note");
      expect((await listMsgs(target(), org.admin, m.id)).data.map((x) => x.id)).toContain(hostNote.id);

      // End session 1 and start session 2: isChatEnabled remains false.
      const ended = await postHostAction(target(), org.member, `/v1/meetings/${m.id}/end`);
      expect(ended.isChatEnabled).toBe(false);
      await join(target(), org.member, m.id);
      await expectErrorEnvelope(
        await postMeetingMsg(target(), org.admin, m.id, { body: { body: "still off" } }),
        "meeting_chat_disabled",
      );

      // All three PATCH flags can be sent together.
      const combo = await patchMeeting(target(), org.member, m.id, {
        isLocked: true,
        isLobbyEnabled: true,
        isChatEnabled: true,
      });
      expect(combo).toMatchObject({ isLocked: true, isLobbyEnabled: true, isChatEnabled: true });
    } finally {
      hostSock.close();
      adminSock.close();
      ownerSock.close();
    }
  });

  test("isolation: other-org 404, guest participant sends and reads, non-participant guest 404, lobby person empty list and no frame", async () => {
    const org = await orgWithRoles(target());
    const otherOrgUser = await person(target(), "owner");
    const nonPartGuest = await person(target(), "guest", org.orgId);

    const m = await create(target(), org.member, {
      kind: "scheduled",
      title: "Isolation",
      participantIds: [org.guest.userId, org.admin.userId],
      isLobbyEnabled: true,
    });

    // Admit the guest participant; leave admin in the lobby (pending, then waiting).
    await join(target(), org.member, m.id);
    await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.guest.userId}/admit`);
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/meetings/${m.id}/join`, { cookie: org.admin.cookie, body: {} }),
      "meeting_not_admitted",
    );

    const otherSock = await connect(target(), otherOrgUser);
    const guestPartSock = await connect(target(), org.guest);
    const nonPartGuestSock = await connect(target(), nonPartGuest);
    const lobbySock = await connect(target(), org.admin);
    const guestChannel = await createChannel(target(), org.member, [nonPartGuest.userId]);

    try {
      // Guest participant sends and reads like a member.
      const guestMsg = await sendMsg(target(), org.guest, m.id, "guest hello");
      expect((await listMsgs(target(), org.guest, m.id)).data.map((x) => x.id)).toEqual([guestMsg.id]);
      await nextMeetingEvent(guestPartSock, "meeting.message_created", m.id);

      // Other-org member and non-participant guest get 404 on both routes.
      for (const outsider of [otherOrgUser, nonPartGuest]) {
        await expectErrorEnvelope(
          await postMeetingMsg(target(), outsider, m.id, { body: { body: "nope" } }),
          "not_found",
        );
        await expectErrorEnvelope(
          await api(target(), "GET", `/v1/meetings/${m.id}/messages`, { cookie: outsider.cookie }),
          "not_found",
        );
      }

      // Person in the lobby of their first session gets an empty list and no message_created frame.
      expect(await listMsgs(target(), org.admin, m.id)).toEqual({ data: [], nextCursor: null });

      // Prove no message_created frame reached lobbySock, otherSock, or nonPartGuestSock.
      await patchMeeting(target(), org.member, m.id, { isChatEnabled: false });
      await nextMeetingEvent(lobbySock, "meeting.settings_changed", m.id);
      expect(
        lobbySock.frames.filter(
          (f) => f.type === "event" && (f.event as { type?: string }).type === "meeting.message_created",
        ),
      ).toHaveLength(0);

      await deliverSentinel(target(), otherOrgUser, otherSock);
      expect(
        otherSock.frames.filter(
          (f) => f.type === "event" && (f.event as { type?: string }).type === "meeting.message_created",
        ),
      ).toHaveLength(0);

      const sentinelMsg = await say(target(), org.member, guestChannel.id, "guest sentinel");
      await nonPartGuestSock.next(
        (f) =>
          f.type === "event" &&
          (f.event as { type?: string; data?: { message?: { id?: string } } }).type === "message.created" &&
          (f.event as { data?: { message?: { id?: string } } }).data?.message?.id === sentinelMsg.id,
        5000,
      );
      expect(
        nonPartGuestSock.frames.filter(
          (f) => f.type === "event" && (f.event as { type?: string }).type === "meeting.message_created",
        ),
      ).toHaveLength(0);
    } finally {
      otherSock.close();
      guestPartSock.close();
      nonPartGuestSock.close();
      lobbySock.close();
    }
  });
});
