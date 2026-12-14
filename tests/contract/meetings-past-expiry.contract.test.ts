// Contract tests for past-meeting 30-day (720h) expiry, scheduleState/expiresAt labels,
// live-call continuity, reopening, and strict join order across both Door 1 and Door 2.
import { expect, setDefaultTimeout, test } from "bun:test";

import { allDay, calendarApi, type CalendarEvent, timed, utcDate, utcWallClock } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { listMsgs, patchMeeting, postHostAction, postMeetingMsg, sendMsg } from "./meetings-chat-helpers.ts";
import { create, join, type MeetingDetail, participant, read } from "./meetings-fixtures.ts";
import { allPages, api, json, orgWithRoles, type Person } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

const DAY_MS = 86_400_000;
const MEETING_GRACE_MS = 30 * 24 * 3_600 * 1_000;

const allDayEndMs = (endOn: string): number => Date.parse(`${endOn}T00:00:00.000Z`) + 2 * DAY_MS;
const graceIso = (endMs: number): string => new Date(endMs + MEETING_GRACE_MS).toISOString();

describeContract("meetings", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { addMeeting } = rsvpApi(target);

  const addOccurrenceMeeting = (who: Person, masterId: string, instanceStart: string) =>
    call(who, "POST", `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=${encodeURIComponent(instanceStart)}`);

  const joinRes = (who: Person, meetingId: string) =>
    api(target(), "POST", `/v1/meetings/${meetingId}/join`, { cookie: who.cookie, body: {} });

  async function listed(who: Person, meetingId: string): Promise<MeetingDetail> {
    const rows = await allPages<MeetingDetail>(target(), who.cookie, "/v1/meetings", 100);
    const found = rows.find((m) => m.id === meetingId);
    if (!found) throw new Error(`meeting ${meetingId} missing from list`);
    return found;
  }

  async function expectLabels(who: Person, meetingId: string, scheduleState: string | null, expiresAt: string | null) {
    const detail = await read(target(), who, meetingId);
    const row = await listed(who, meetingId);
    expect([detail.scheduleState, detail.expiresAt]).toEqual([scheduleState, expiresAt]);
    expect([row.scheduleState, row.expiresAt]).toEqual([scheduleState, expiresAt]);
    return detail;
  }

  async function linkedTimed(host: Person, title: string, startLocal: string, attendeeIds: string[], rrule?: string) {
    const ev = await createEvent(host, {
      title,
      attendeeIds,
      ...(rrule ? { rrule } : {}),
      ...timed(startLocal, 60, "UTC"),
    });
    const linked = await json<CalendarEvent>(await addMeeting(host, ev.id), 200);
    return { ev: linked, meetingId: (linked.conference as unknown as AchillesConference).meetingId };
  }

  async function linkedAllDay(host: Person, title: string, startOn: string, endOn: string, attendeeIds: string[], rrule?: string) {
    const ev = await createEvent(host, {
      title,
      attendeeIds,
      ...(rrule ? { rrule } : {}),
      ...allDay(startOn, endOn),
    });
    const linked = await json<CalendarEvent>(await addMeeting(host, ev.id), 200);
    return { ev: linked, meetingId: (linked.conference as unknown as AchillesConference).meetingId };
  }

  test("1. single timed events report upcoming, grace, and expired with exact expiresAt in detail and list", async () => {
    const org = await orgWithRoles(target());
    const future = await linkedTimed(org.member, "Q4 roadmap kickoff", utcWallClock(120), [org.admin.userId]);
    const recent = await linkedTimed(org.member, "Design critique", utcWallClock(-10 * 1440), [org.admin.userId]);
    const old = await linkedTimed(org.member, "Legacy audit debrief", utcWallClock(-31 * 1440), [org.admin.userId]);

    await expectLabels(org.member, future.meetingId, "upcoming", graceIso(Date.parse(future.ev.endAt!)));
    await join(target(), org.admin, future.meetingId);

    await expectLabels(org.member, recent.meetingId, "grace", graceIso(Date.parse(recent.ev.endAt!)));
    await join(target(), org.admin, recent.meetingId);

    await expectLabels(org.member, old.meetingId, "expired", graceIso(Date.parse(old.ev.endAt!)));
    await expectErrorEnvelope(await joinRes(org.admin, old.meetingId), "meeting_ended");
    await expectErrorEnvelope(await joinRes(org.member, old.meetingId), "meeting_ended");
  });

  test("2. single all-day events and moved all-day occurrences use (endOn + 2 days) 00:00Z + 720h", async () => {
    const org = await orgWithRoles(target());
    const tomorrow = utcDate(1);
    const tenDaysAgo = utcDate(-10);
    const thirtyFiveDaysAgo = utcDate(-35);

    const upcomingAd = await linkedAllDay(org.member, "Company summit", tomorrow, tomorrow, [org.admin.userId]);
    const graceAd = await linkedAllDay(org.member, "Quarterly offsite", tenDaysAgo, tenDaysAgo, [org.admin.userId]);
    const expiredAd = await linkedAllDay(org.member, "Annual planning", thirtyFiveDaysAgo, thirtyFiveDaysAgo, [org.admin.userId]);

    await expectLabels(org.member, upcomingAd.meetingId, "upcoming", graceIso(allDayEndMs(tomorrow)));
    await join(target(), org.admin, upcomingAd.meetingId);

    await expectLabels(org.member, graceAd.meetingId, "grace", graceIso(allDayEndMs(tenDaysAgo)));
    await join(target(), org.admin, graceAd.meetingId);

    await expectLabels(org.member, expiredAd.meetingId, "expired", graceIso(allDayEndMs(thirtyFiveDaysAgo)));
    await expectErrorEnvelope(await joinRes(org.admin, expiredAd.meetingId), "meeting_ended");

    // Bounded all-day series ending >30 days ago becomes grace when last occurrence moves within 30 days.
    const startSeriesOn = utcDate(-35);
    const movedToOn = utcDate(-5);
    const adSeries = await linkedAllDay(
      org.member,
      "Release week focus",
      startSeriesOn,
      startSeriesOn,
      [org.admin.userId],
      "FREQ=DAILY;COUNT=3",
    );
    const ruleLastOn = new Date(Date.parse(`${startSeriesOn}T00:00:00.000Z`) + 2 * DAY_MS).toISOString().slice(0, 10);
    await expectLabels(org.member, adSeries.meetingId, "expired", graceIso(allDayEndMs(ruleLastOn)));
    await expectErrorEnvelope(await joinRes(org.admin, adSeries.meetingId), "meeting_ended");

    const movedRes = await call(org.member, "PATCH", `/v1/calendar/events/${adSeries.ev.id}`, {
      editScope: "this",
      instanceStart: `${ruleLastOn}T00:00:00.000Z`,
      startOn: movedToOn,
      endOn: movedToOn,
    });
    expect(movedRes.status, await movedRes.text()).toBe(200);
    await expectLabels(org.member, adSeries.meetingId, "grace", graceIso(allDayEndMs(movedToOn)));
    await join(target(), org.admin, adSeries.meetingId);
  });

  test("3. bounded timed series extends on moved occurrence (reverts on unlink) and own occurrence in unbounded series", async () => {
    const org = await orgWithRoles(target());
    const startLocal = utcWallClock(60);
    const startMs = Date.parse(`${startLocal}Z`);
    const occ1Key = new Date(startMs + DAY_MS).toISOString();
    const ruleEndMs = startMs + DAY_MS + 60 * 60_000;

    const series = await linkedTimed(org.member, "Platform sync", startLocal, [org.admin.userId], "FREQ=DAILY;COUNT=2");
    await expectLabels(org.member, series.meetingId, "upcoming", graceIso(ruleEndMs));

    const movedStartLocal = new Date(startMs + 10 * DAY_MS).toISOString().slice(0, 19);
    const movedEndMs = Date.parse(`${movedStartLocal}Z`) + 60 * 60_000;
    const moveRes = await call(org.member, "PATCH", `/v1/calendar/events/${series.ev.id}`, {
      editScope: "this",
      instanceStart: occ1Key,
      startLocal: movedStartLocal,
    });
    expect(moveRes.status, await moveRes.text()).toBe(200);
    await expectLabels(org.member, series.meetingId, "upcoming", graceIso(movedEndMs));

    const unlinkRes = await call(org.member, "PATCH", `/v1/calendar/events/${series.ev.id}`, {
      editScope: "this",
      instanceStart: occ1Key,
      conference: null,
    });
    expect(unlinkRes.status, await unlinkRes.text()).toBe(200);
    await expectLabels(org.member, series.meetingId, "upcoming", graceIso(ruleEndMs));

    // Unbounded series itself emits null labels while an own-meeting on a >30-day-past occurrence is expired.
    const pastAnchor = utcWallClock(-35 * 1440);
    const pastOccKey = `${pastAnchor}.000Z`;
    const pastOccEndMs = Date.parse(pastOccKey) + 60 * 60_000;
    const unbounded = await createEvent(org.member, {
      title: "Engineering standup",
      attendeeIds: [org.admin.userId],
      rrule: "FREQ=DAILY",
      ...timed(pastAnchor, 60, "UTC"),
    });
    const ownEv = await json<CalendarEvent>(await addOccurrenceMeeting(org.member, unbounded.id, pastOccKey), 200);
    const ownMeetingId = (ownEv.conference as unknown as AchillesConference).meetingId;

    await expectLabels(org.member, ownMeetingId, "expired", graceIso(pastOccEndMs));
    await expectErrorEnvelope(await joinRes(org.admin, ownMeetingId), "meeting_ended");

    const seriesLinked = await json<CalendarEvent>(await addMeeting(org.member, unbounded.id), 200);
    const seriesMeetingId = (seriesLinked.conference as unknown as AchillesConference).meetingId;
    await expectLabels(org.member, seriesMeetingId, null, null);
    await join(target(), org.admin, seriesMeetingId);
  });

  test("4. live call runs on across the 30-day limit, returns to idle on end, then refuses join and chat send", async () => {
    const org = await orgWithRoles(target());
    const { ev, meetingId } = await linkedTimed(
      org.member,
      "Production incident bridge",
      utcWallClock(-120),
      [org.admin.userId, org.owner.userId],
    );
    await patchMeeting(target(), org.member, meetingId, { isLobbyEnabled: true });
    await postHostAction(target(), org.member, `/v1/meetings/${meetingId}/participants/${org.admin.userId}/admit`);

    await join(target(), org.member, meetingId);
    const shiftRes = await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, {
      startLocal: utcWallClock(-31 * 1440),
    });
    expect(shiftRes.status, await shiftRes.text()).toBe(200);

    const liveDetail = await read(target(), org.member, meetingId);
    expect(liveDetail.status).toBe("live");
    expect(liveDetail.scheduleState).toBe("expired");

    await join(target(), org.member, meetingId);
    await join(target(), org.admin, meetingId);

    await expectErrorEnvelope(await joinRes(org.owner, meetingId), "meeting_not_admitted");
    expect(participant(await read(target(), org.member, meetingId), org.owner.userId).admissionState).toBe("waiting");
    await postHostAction(target(), org.member, `/v1/meetings/${meetingId}/participants/${org.owner.userId}/admit`);
    await join(target(), org.owner, meetingId);

    await sendMsg(target(), org.member, meetingId, "Follow-up notes posted");

    const ended = await json<MeetingDetail>(
      await api(target(), "POST", `/v1/meetings/${meetingId}/end`, { cookie: org.member.cookie, body: {} }),
      200,
    );
    expect(ended).toMatchObject({ status: "idle", endReason: null, scheduleState: "expired" });
    expect((ended as unknown as { endedAt: string | null }).endedAt).toBeNull();

    await expectErrorEnvelope(await joinRes(org.member, meetingId), "meeting_ended");
    await expectErrorEnvelope(await joinRes(org.admin, meetingId), "meeting_ended");

    const msgs = await listMsgs(target(), org.member, meetingId);
    expect(msgs.data.map((m) => m.body)).toEqual(["Follow-up notes posted"]);
    await expectErrorEnvelope(
      await postMeetingMsg(target(), org.member, meetingId, { body: { body: "After end" } }),
      "meeting_not_live",
    );
  });

  test("5. moving an expired event or extending an expired series reopens the same meeting; metadata edits do not", async () => {
    const org = await orgWithRoles(target());
    const single = await linkedTimed(org.member, "Vendor review", utcWallClock(-31 * 1440), [org.admin.userId]);
    expect((await read(target(), org.member, single.meetingId)).scheduleState).toBe("expired");
    await expectErrorEnvelope(await joinRes(org.admin, single.meetingId), "meeting_ended");

    const metaRes = await call(org.member, "PATCH", `/v1/calendar/events/${single.ev.id}`, {
      title: "Vendor review updated",
      description: "Agenda refreshed",
      location: "Boardroom A",
    });
    expect(metaRes.status, await metaRes.text()).toBe(200);
    expect((await read(target(), org.member, single.meetingId)).scheduleState).toBe("expired");
    await expectErrorEnvelope(await joinRes(org.admin, single.meetingId), "meeting_ended");

    const moveRes = await call(org.member, "PATCH", `/v1/calendar/events/${single.ev.id}`, {
      startLocal: utcWallClock(120),
    });
    expect(moveRes.status, await moveRes.text()).toBe(200);
    expect((await read(target(), org.member, single.meetingId)).scheduleState).toBe("upcoming");
    await join(target(), org.admin, single.meetingId);

    const series = await linkedTimed(
      org.member,
      "Sprint retrospective",
      utcWallClock(-35 * 1440),
      [org.admin.userId],
      "FREQ=DAILY;COUNT=2",
    );
    expect((await read(target(), org.member, series.meetingId)).scheduleState).toBe("expired");
    await expectErrorEnvelope(await joinRes(org.admin, series.meetingId), "meeting_ended");

    const extendRes = await call(org.member, "PATCH", `/v1/calendar/events/${series.ev.id}`, {
      editScope: "all",
      rrule: "FREQ=DAILY;COUNT=40",
    });
    expect(extendRes.status, await extendRes.text()).toBe(200);
    expect((await read(target(), org.member, series.meetingId)).scheduleState).toBe("upcoming");
    await join(target(), org.admin, series.meetingId);
  });

  test("6. cancelled events refuse immediately with null schedule fields and event_cancelled", async () => {
    const org = await orgWithRoles(target());
    for (const offsetMin of [-10 * 1440, -35 * 1440]) {
      const { ev, meetingId } = await linkedTimed(org.member, "Cancelled session", utcWallClock(offsetMin), [org.admin.userId]);
      const del = await call(org.member, "DELETE", `/v1/calendar/events/${ev.id}`);
      expect(del.status, await del.text()).toBe(204);

      await expectErrorEnvelope(await joinRes(org.admin, meetingId), "meeting_ended");
      const detail = await expectLabels(org.member, meetingId, null, null);
      expect(detail.endReason).toBe("event_cancelled");
    }
  });

  test("7. strict join order: ended, expired, locked, lobby", async () => {
    const org = await orgWithRoles(target());
    const expired = await linkedTimed(org.member, "Expired locked lobby", utcWallClock(-31 * 1440), [org.admin.userId]);
    await patchMeeting(target(), org.member, expired.meetingId, { isLocked: true, isLobbyEnabled: true });

    await expectErrorEnvelope(await joinRes(org.admin, expired.meetingId), "meeting_ended");
    expect(participant(await read(target(), org.member, expired.meetingId), org.admin.userId).admissionState).toBe("pending");

    const endedRes = await call(org.member, "DELETE", `/v1/calendar/events/${expired.ev.id}/conference`);
    expect(endedRes.status, await endedRes.text()).toBe(204);
    await expectErrorEnvelope(await joinRes(org.admin, expired.meetingId), "meeting_ended");
    expect(participant(await read(target(), org.member, expired.meetingId), org.admin.userId).admissionState).toBe("pending");
    await expectLabels(org.member, expired.meetingId, null, null);

    const grace = await linkedTimed(org.member, "Grace locked lobby", utcWallClock(-120), [org.admin.userId]);
    await patchMeeting(target(), org.member, grace.meetingId, { isLocked: true, isLobbyEnabled: true });

    await expectErrorEnvelope(await joinRes(org.admin, grace.meetingId), "meeting_locked");
    expect(participant(await read(target(), org.member, grace.meetingId), org.admin.userId).admissionState).toBe("pending");

    await patchMeeting(target(), org.member, grace.meetingId, { isLocked: false });
    await expectErrorEnvelope(await joinRes(org.admin, grace.meetingId), "meeting_not_admitted");
    expect(participant(await read(target(), org.member, grace.meetingId), org.admin.userId).admissionState).toBe("waiting");
  });

  test("8. adding a conference to a >30-day-past event or occurrence reads expired until moved forward", async () => {
    const org = await orgWithRoles(target());
    const singleEv = await createEvent(org.member, {
      title: "Archived kickoff",
      attendeeIds: [org.admin.userId],
      ...timed(utcWallClock(-35 * 1440), 60, "UTC"),
    });
    const linkedSingle = await json<CalendarEvent>(await addMeeting(org.member, singleEv.id), 200);
    const singleMtg = (linkedSingle.conference as unknown as AchillesConference).meetingId;
    expect((await read(target(), org.member, singleMtg)).scheduleState).toBe("expired");
    await expectErrorEnvelope(await joinRes(org.member, singleMtg), "meeting_ended");

    const moveSingle = await call(org.member, "PATCH", `/v1/calendar/events/${singleEv.id}`, { startLocal: utcWallClock(60) });
    expect(moveSingle.status, await moveSingle.text()).toBe(200);
    expect((await read(target(), org.member, singleMtg)).scheduleState).toBe("upcoming");
    await join(target(), org.member, singleMtg);

    const pastStart = utcWallClock(-35 * 1440);
    const occKey = `${pastStart}.000Z`;
    const seriesEv = await createEvent(org.member, {
      title: "Recurring retro",
      attendeeIds: [org.admin.userId],
      rrule: "FREQ=DAILY",
      ...timed(pastStart, 60, "UTC"),
    });
    const ownEv = await json<CalendarEvent>(await addOccurrenceMeeting(org.member, seriesEv.id, occKey), 200);
    const ownMtg = (ownEv.conference as unknown as AchillesConference).meetingId;
    expect((await read(target(), org.member, ownMtg)).scheduleState).toBe("expired");
    await expectErrorEnvelope(await joinRes(org.member, ownMtg), "meeting_ended");

    const moveOcc = await call(org.member, "PATCH", `/v1/calendar/events/${seriesEv.id}`, {
      editScope: "this",
      instanceStart: occKey,
      startLocal: utcWallClock(90),
    });
    expect(moveOcc.status, await moveOcc.text()).toBe(200);
    expect((await read(target(), org.member, ownMtg)).scheduleState).toBe("upcoming");
    await join(target(), org.member, ownMtg);
  });

  test("9. instant meetings and standalone scheduled meetings report null scheduleState and expiresAt", async () => {
    const org = await orgWithRoles(target());
    for (const kind of ["instant", "scheduled"] as const) {
      const m = await create(target(), org.member, {
        kind,
        title: `Standalone ${kind}`,
        participantIds: [org.admin.userId],
      });
      expect([m.scheduleState, m.expiresAt]).toEqual([null, null]);
      await expectLabels(org.member, m.id, null, null);
    }
  });
});
