// Contract tests for meeting chat sessions, deny/kick/calendar removal, pagination, and frames.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, type CalendarEvent, timed } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import {
  listMsgs, nextMeetingEvent, patchMeeting, postHostAction, postMeetingMsg, sendMsg,
} from "./meetings-chat-helpers.ts";
import { create, join } from "./meetings-fixtures.ts";
import { api, json, orgWithRoles } from "./org-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("meetings", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { addMeeting } = rsvpApi(target);

  test("sessions: session 1 vs 2, invite during session 1, deny, kick, re-admission, and frames", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, {
      kind: "scheduled",
      title: "Session scoping",
      participantIds: [org.admin.userId, org.guest.userId],
      isLobbyEnabled: true,
    });

    const hostSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);
    const ownerSock = await connect(target(), org.owner);

    try {
      // Session 1: host starts, admits admin, denies guest, invites owner during session 1.
      await join(target(), org.member, m.id);
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.admin.userId}/admit`);
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.guest.userId}/deny`);
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants`, { userIds: [org.owner.userId] });
      // Lobby is on, so newly invited owner is pending until admitted.
      expect(await listMsgs(target(), org.owner, m.id)).toEqual({ data: [], nextCursor: null });
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/admit`);

      const s1a = await sendMsg(target(), org.member, m.id, "s1 host");
      const s1b = await sendMsg(target(), org.admin, m.id, "s1 admin");
      expect([s1a.sessionNumber, s1a.seq]).toEqual([1, 1]);
      expect([s1b.sessionNumber, s1b.seq]).toEqual([1, 2]);

      for (const sock of [hostSock, adminSock, ownerSock]) {
        const f1 = await nextMeetingEvent<{ message: { id: string } }>(sock, "meeting.message_created", m.id);
        const f2 = await nextMeetingEvent<{ message: { id: string } }>(sock, "meeting.message_created", m.id);
        expect([f1.message.id, f2.message.id].sort()).toEqual([s1a.id, s1b.id].sort());
      }

      // Close session 1, start session 2 with lobby on; admin stays in lobby, owner is admitted.
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/end`);
      await join(target(), org.member, m.id);
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/admit`);

      const s2a = await sendMsg(target(), org.member, m.id, "s2 host");
      const s2b = await sendMsg(target(), org.owner, m.id, "s2 owner");
      expect([s2a.sessionNumber, s2a.seq]).toEqual([2, 3]);
      expect([s2b.sessionNumber, s2b.seq]).toEqual([2, 4]);

      // Admin reads only session 1; host and owner read both.
      expect((await listMsgs(target(), org.admin, m.id)).data.map((x) => x.seq)).toEqual([1, 2]);
      expect((await listMsgs(target(), org.member, m.id)).data.map((x) => x.seq)).toEqual([1, 2, 3, 4]);
      expect((await listMsgs(target(), org.owner, m.id)).data.map((x) => x.seq)).toEqual([1, 2, 3, 4]);

      // Kick owner in session 2 -> reads nothing while rejected, gets no frame on s2c (proven via settings_changed).
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/kick`);
      expect(await listMsgs(target(), org.owner, m.id)).toEqual({ data: [], nextCursor: null });
      await expectErrorEnvelope(
        await postMeetingMsg(target(), org.owner, m.id, { body: { body: "kicked" } }),
        "meeting_rejected",
      );

      // Drain s2a and s2b frames from ownerSock before sending s2c.
      await nextMeetingEvent(ownerSock, "meeting.message_created", m.id);
      await nextMeetingEvent(ownerSock, "meeting.message_created", m.id);

      const s2c = await sendMsg(target(), org.member, m.id, "s2 after kick");
      expect(s2c.seq).toBe(5);
      await nextMeetingEvent(hostSock, "meeting.message_created", m.id);

      await patchMeeting(target(), org.member, m.id, { isChatEnabled: false });
      await nextMeetingEvent(ownerSock, "meeting.settings_changed", m.id);
      expect(
        ownerSock.frames.filter(
          (f) => f.type === "event" && (f.event as { type?: string }).type === "meeting.message_created",
        ),
      ).toHaveLength(0);

      // Re-admit owner during session 2 -> reads session 1 and session 2 again.
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/admit`);
      expect((await listMsgs(target(), org.owner, m.id)).data.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5]);

      // Kick owner again without re-admitting, then close session 2: owner reads session 1 again, never session 2.
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/participants/${org.owner.userId}/kick`);
      await postHostAction(target(), org.member, `/v1/meetings/${m.id}/end`);
      expect((await listMsgs(target(), org.owner, m.id)).data.map((x) => x.seq)).toEqual([1, 2]);
    } finally {
      hostSock.close();
      adminSock.close();
      ownerSock.close();
    }
  });

  test("calendar event removal gives 404 on both routes and re-adding starts with no prior sessions", async () => {
    const org = await orgWithRoles(target());
    // Dates at least 10 years ahead when compared with today.
    const ev = await createEvent(org.member, {
      title: "Calendar chat sync",
      attendeeIds: [org.admin.userId],
      ...timed("2037-05-10T10:00:00", 60, "UTC"),
    });
    const withConf = await json<CalendarEvent>(await addMeeting(org.member, ev.id), 200);
    const meetingId = (withConf.conference as unknown as AchillesConference).meetingId;

    await join(target(), org.member, meetingId);
    const s1 = await sendMsg(target(), org.member, meetingId, "week 1");
    expect((await listMsgs(target(), org.admin, meetingId)).data.map((x) => x.id)).toEqual([s1.id]);

    // Remove admin from the event -> 404 on both POST and GET.
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { attendeeIds: [] }), 200);
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.admin, meetingId, { body: { body: "removed" } }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/meetings/${meetingId}/messages`, { cookie: org.admin.cookie }),
      "not_found",
    );

    // Move to session 2, then re-add admin -> admin reads only session 2, never session 1.
    await postHostAction(target(), org.member, `/v1/meetings/${meetingId}/end`);
    await join(target(), org.member, meetingId);
    const s2 = await sendMsg(target(), org.member, meetingId, "week 2");
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { attendeeIds: [org.admin.userId] }), 200);

    expect((await listMsgs(target(), org.admin, meetingId)).data.map((x) => x.id)).toEqual([s2.id]);
    expect((await listMsgs(target(), org.member, meetingId)).data.map((x) => x.id)).toEqual([s1.id, s2.id]);
  });

  test("pagination with cursor, afterSeq, beforeSeq across a hidden session, with no empty page carrying nextCursor", async () => {
    const org = await orgWithRoles(target());
    const m = await create(target(), org.member, {
      kind: "scheduled",
      title: "Pagination",
      participantIds: [org.admin.userId],
      isLobbyEnabled: false,
    });

    // Session 1: admin admitted -> seq 1, 2.
    await join(target(), org.member, m.id);
    await sendMsg(target(), org.member, m.id, "m1");
    await sendMsg(target(), org.admin, m.id, "m2");
    await postHostAction(target(), org.member, `/v1/meetings/${m.id}/end`);

    // Session 2: lobby on, admin never admitted -> seq 3, 4, 5 hidden from admin.
    await patchMeeting(target(), org.member, m.id, { isLobbyEnabled: true });
    await join(target(), org.member, m.id);
    await sendMsg(target(), org.member, m.id, "m3");
    await sendMsg(target(), org.member, m.id, "m4");
    await sendMsg(target(), org.member, m.id, "m5");
    await postHostAction(target(), org.member, `/v1/meetings/${m.id}/end`);

    // Session 3: lobby off, admin admitted -> seq 6, 7.
    await patchMeeting(target(), org.member, m.id, { isLobbyEnabled: false });
    await join(target(), org.member, m.id);
    await sendMsg(target(), org.member, m.id, "m6");
    await sendMsg(target(), org.admin, m.id, "m7");

    // Host sees contiguous 1..7.
    expect((await listMsgs(target(), org.member, m.id)).data.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    // Default newest page walks backward across the hidden session without empty cursor pages.
    const p1 = await listMsgs(target(), org.admin, m.id, "limit=2");
    expect(p1.data.map((x) => x.seq)).toEqual([6, 7]);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await listMsgs(target(), org.admin, m.id, `limit=2&cursor=${encodeURIComponent(p1.nextCursor ?? "")}`);
    expect(p2.data.map((x) => x.seq)).toEqual([1, 2]);
    expect(p2.nextCursor).toBeNull();

    // limit=1 backward across the hidden session: 7 -> 6 -> 2 -> 1 -> null.
    const seenBack: number[] = [];
    let cur: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const page = await listMsgs(
        target(),
        org.admin,
        m.id,
        cur ? `limit=1&cursor=${encodeURIComponent(cur)}` : "limit=1",
      );
      expect(page.data).toHaveLength(1);
      seenBack.push(page.data[0].seq);
      cur = page.nextCursor;
      if (i < 3) expect(cur).not.toBeNull();
      else expect(cur).toBeNull();
    }
    expect(seenBack).toEqual([7, 6, 2, 1]);

    // afterSeq walks forward across the hidden session.
    const f1 = await listMsgs(target(), org.admin, m.id, "afterSeq=0&limit=2");
    expect(f1.data.map((x) => x.seq)).toEqual([1, 2]);
    expect(f1.nextCursor).not.toBeNull();
    const f2 = await listMsgs(target(), org.admin, m.id, `limit=2&cursor=${encodeURIComponent(f1.nextCursor ?? "")}`);
    expect(f2.data.map((x) => x.seq)).toEqual([6, 7]);
    expect(f2.nextCursor).toBeNull();

    expect((await listMsgs(target(), org.admin, m.id, "afterSeq=2&limit=2")).data.map((x) => x.seq)).toEqual([6, 7]);
    expect((await listMsgs(target(), org.admin, m.id, "beforeSeq=6&limit=2")).data.map((x) => x.seq)).toEqual([1, 2]);
    expect(await listMsgs(target(), org.admin, m.id, "beforeSeq=1")).toEqual({ data: [], nextCursor: null });

    // limit > 100 is lowered rather than refused; limit <= 0 or bad cursor is 400.
    expect((await listMsgs(target(), org.member, m.id, "limit=150")).data).toHaveLength(7);
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/meetings/${m.id}/messages?limit=0`, { cookie: org.member.cookie }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/meetings/${m.id}/messages?cursor=not-valid`, { cookie: org.member.cookie }),
      "invalid_request",
    );

    // Two of cursor, afterSeq, beforeSeq together -> 400 invalid_request.
    for (const q of [
      "afterSeq=1&beforeSeq=5",
      `afterSeq=1&cursor=${encodeURIComponent(f1.nextCursor ?? "")}`,
      `beforeSeq=6&cursor=${encodeURIComponent(p1.nextCursor ?? "")}`,
    ]) {
      await expectErrorEnvelope(
        await api(target(), "GET", `/v1/meetings/${m.id}/messages?${q}`, { cookie: org.admin.cookie }),
        "invalid_request",
      );
    }
  });
});
