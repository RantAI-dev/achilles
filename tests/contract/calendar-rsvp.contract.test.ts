// Contract for RSVP, propose time, reminder settings and "Add Achilles Meeting"
// (docs/calendar-meetings.md "Calendar"): answers on single events, whole series, one occurrence and
// exception rows; proposals; how answers show on reads and free/busy; the reminderMinutes field; the
// conference routes with their guard order, the forgery guard, and 503 on a server without a media plane.
// Written by the lead before the build; do not edit to make them pass.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import {
  ATTENDEE_KEYS, calendarApi, type CalendarEvent, count, EVENT_KEYS, timed, unique, utcWallClock,
} from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi, signInOn, type SpawnedServer, spawnServer } from "./calendar-rsvp-fixtures.ts";
import { rows } from "./chat-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { read as readMeeting } from "./meetings-fixtures.ts";
import { allPages, api, auditActions, json, orgWithRoles, person } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

const JAN = "?fromAt=2027-01-01T00:00:00.000Z&toAt=2027-03-01T00:00:00.000Z";
/** Mondays 10:00 in Jakarta (UTC+7) from 2027-01-04: the instance keys of a weekly COUNT=6 series. */
const K = ["2027-01-04T03:00:00.000Z", "2027-01-11T03:00:00.000Z", "2027-01-18T03:00:00.000Z", "2027-01-25T03:00:00.000Z", "2027-02-01T03:00:00.000Z", "2027-02-08T03:00:00.000Z"];
const weekly = (extra: Record<string, unknown> = {}) => ({ rrule: "FREQ=WEEKLY;COUNT=6", ...timed("2027-01-04T10:00:00"), ...extra });

const spawned: SpawnedServer[] = [];
afterAll(async () => {
  for (const s of spawned) await s.stop();
}, 30_000);

describeContract("calendar.rsvp", (target) => {
  const { call, createEvent, freeBusy, team } = calendarApi(target);
  const { rsvp, propose, addMeeting, removeMeeting, answer } = rsvpApi(target);

  async function window(who: { cookie: string }): Promise<CalendarEvent[]> {
    return allPages<CalendarEvent>(target(), who.cookie, `/v1/calendar/events${JAN}`);
  }
  async function getEvent(who: { cookie: string }, id: string): Promise<CalendarEvent> {
    return json<CalendarEvent>(await api(target(), "GET", `/v1/calendar/events/${id}`, { cookie: who.cookie }), 200);
  }
  function rsvpOf(e: CalendarEvent, userId: string): string | undefined {
    return e.attendees.find((a) => a.userId === userId)?.rsvp;
  }
  async function fieldsOf(res: Response): Promise<string[]> {
    return ((await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? []).sort();
  }

  test("openapi.json documents the RSVP, propose-time and conference routes and the new fields", () => {
    const doc = openapi as { paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, { properties?: Record<string, unknown> }> } };
    expect(Object.keys(doc.paths["/v1/calendar/events/{eventId}/rsvp"] ?? {})).toContain("post");
    expect(Object.keys(doc.paths["/v1/calendar/events/{eventId}/propose-time"] ?? {})).toContain("post");
    expect(Object.keys(doc.paths["/v1/calendar/events/{eventId}/conference"] ?? {}).sort()).toEqual(expect.arrayContaining(["delete", "post"]));
    const s = doc.components.schemas;
    expect(Object.keys(s.EventResponse.properties ?? {})).toContain("reminderMinutes");
    expect(Object.keys(s.CreateEventRequest.properties ?? {})).toContain("reminderMinutes");
    expect(Object.keys(s.PatchEventRequest.properties ?? {})).toContain("reminderMinutes");
    expect(Object.keys(s.EventAttendeeResponse.properties ?? {}).sort()).toEqual(ATTENDEE_KEYS);
  });

  test("single event: an attendee accepts, changes to tentative and declines; a repeat writes nothing", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { title: "Vendor contract review", attendeeIds: [org.admin.userId], ...timed("2027-01-06T14:00:00") });
    expect(rsvpOf(ev, org.admin.userId)).toBe("needs_action");

    const first = await answer(org.admin, ev.id, { rsvp: "accepted" });
    expect(first).toEqual({ eventId: ev.id, instanceStart: null, userId: org.admin.userId, rsvp: "accepted", proposedStartAt: null, proposedEndAt: null });
    expect(rsvpOf(await getEvent(org.member, ev.id), org.admin.userId)).toBe("accepted");
    await answer(org.admin, ev.id, { rsvp: "accepted" });
    expect(count(await auditActions(target(), org.orgId), "calendar.rsvp_updated")).toBe(1);

    expect((await answer(org.admin, ev.id, { rsvp: "tentative" })).rsvp).toBe("tentative");
    expect((await answer(org.admin, ev.id, { rsvp: "declined" })).rsvp).toBe("declined");
    const read = await getEvent(org.admin, ev.id);
    expect(rsvpOf(read, org.admin.userId)).toBe("declined");
    for (const a of read.attendees) expect(Object.keys(a).sort()).toEqual(ATTENDEE_KEYS);
    expect(count(await auditActions(target(), org.orgId), "calendar.rsvp_updated")).toBe(3);
  });

  test("bodies: an unknown answer, needs_action, an unknown field or a bad id is 400; a single event refuses instanceStart", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { attendeeIds: [org.admin.userId], ...timed("2027-01-06T14:00:00") });
    expect(await fieldsOf(await rsvp(org.admin, ev.id, { rsvp: "maybe" }))).toEqual(["/rsvp"]);
    expect(await fieldsOf(await rsvp(org.admin, ev.id, { rsvp: "needs_action" }))).toEqual(["/rsvp"]);
    await expectErrorEnvelope(await rsvp(org.admin, ev.id, { rsvp: "accepted", note: "x" }), "invalid_request");
    await expectErrorEnvelope(await rsvp(org.admin, "not-a-uuid", { rsvp: "accepted" }), "invalid_request");
    expect(await fieldsOf(await rsvp(org.admin, ev.id, { rsvp: "accepted", instanceStart: ev.startAt }))).toEqual(["/instanceStart"]);
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/calendar/events/${ev.id}/rsvp`, { cookie: org.admin.cookie, rawBody: JSON.stringify({ rsvp: "accepted", pad: "x".repeat(17_000) }) }),
      "payload_too_large",
    );
    expect(count(await auditActions(target(), org.orgId), "calendar.rsvp_updated")).toBe(0);
  });

  test("access: the organizer is 409, a teammate who is not invited is 403, an outsider is 404, a cancelled event is 409", async () => {
    const org = await orgWithRoles(target());
    const teamId = await team(org.owner, org.member, [org.admin]);
    const outsider = await person(target(), "member", org.orgId);
    const other = await orgWithRoles(target());
    const ev = await createEvent(org.member, { layer: "team", teamId, attendeeIds: [org.owner.userId], ...timed("2027-01-06T14:00:00") });

    await expectErrorEnvelope(await rsvp(org.member, ev.id, { rsvp: "declined" }), "conflict");
    await expectErrorEnvelope(await rsvp(org.admin, ev.id, { rsvp: "accepted" }), "permission_denied");
    await expectErrorEnvelope(await rsvp(outsider, ev.id, { rsvp: "accepted" }), "not_found");
    await expectErrorEnvelope(await rsvp(other.member, ev.id, { rsvp: "accepted" }), "not_found");
    await expectErrorEnvelope(await propose(outsider, ev.id, { startAt: "2027-01-06T08:00:00.000Z", endAt: "2027-01-06T09:00:00.000Z" }), "not_found");

    expect((await call(org.member, "DELETE", `/v1/calendar/events/${ev.id}`)).status).toBe(204);
    await expectErrorEnvelope(await rsvp(org.owner, ev.id, { rsvp: "accepted" }), "conflict");
  });

  test("guests: an invited guest answers and proposes; an uninvited guest is 404", async () => {
    const org = await orgWithRoles(target());
    const otherGuest = await person(target(), "guest", org.orgId);
    const ev = await createEvent(org.member, { title: "Client kickoff", attendeeIds: [org.guest.userId], ...timed("2027-01-07T09:00:00") });
    expect((await answer(org.guest, ev.id, { rsvp: "tentative" })).rsvp).toBe("tentative");
    expect((await json(await propose(org.guest, ev.id, { startAt: "2027-01-07T05:00:00.000Z", endAt: "2027-01-07T06:00:00.000Z" }), 200)).proposedStartAt).toBe("2027-01-07T05:00:00.000Z");
    await expectErrorEnvelope(await rsvp(otherGuest, ev.id, { rsvp: "accepted" }), "not_found");
  });

  test("series: a whole-series answer shows on every occurrence, one occurrence can differ, and a later series answer replaces it", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId], ...weekly() });

    const all = await answer(org.admin, master.id, { rsvp: "accepted" });
    expect(all).toMatchObject({ eventId: master.id, instanceStart: null, userId: org.admin.userId });
    const one = await answer(org.admin, master.id, { rsvp: "declined", instanceStart: K[2] });
    expect(one).toMatchObject({ eventId: master.id, instanceStart: K[2] });
    let occ = (await window(org.member)).filter((e) => e.seriesId === master.id);
    expect(occ.map((e) => rsvpOf(e, org.admin.userId))).toEqual(["accepted", "accepted", "declined", "accepted", "accepted", "accepted"]);

    await answer(org.admin, master.id, { rsvp: "tentative" });
    occ = (await window(org.admin)).filter((e) => e.seriesId === master.id);
    expect(occ.map((e) => rsvpOf(e, org.admin.userId))).toEqual(Array(6).fill("tentative"));

    expect(await fieldsOf(await rsvp(org.admin, master.id, { rsvp: "accepted", instanceStart: "2027-01-05T03:00:00.000Z" }))).toEqual(["/instanceStart"]);
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[3])}`)).status).toBe(204);
    await expectErrorEnvelope(await rsvp(org.admin, master.id, { rsvp: "accepted", instanceStart: K[3] }), "conflict");
  });

  test("series: answering a moved occurrence writes the exception row, by series key or by the exception's own id", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId], ...weekly() });
    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], startLocal: "2027-01-12T15:00:00" }),
      200,
    );
    const viaKey = await answer(org.admin, master.id, { rsvp: "declined", instanceStart: K[1] });
    expect(viaKey).toMatchObject({ eventId: exception.id, instanceStart: K[1], rsvp: "declined" });
    expect(rsvpOf(await getEvent(org.admin, exception.id), org.admin.userId)).toBe("declined");
    expect(await answer(org.admin, exception.id, { rsvp: "accepted" })).toMatchObject({ eventId: exception.id, instanceStart: K[1] });
    const listed = (await window(org.admin)).find((e) => e.id === exception.id);
    expect(listed && rsvpOf(listed, org.admin.userId)).toBe("accepted");
    expect(await fieldsOf(await rsvp(org.admin, exception.id, { rsvp: "accepted", instanceStart: K[1] }))).toEqual(["/instanceStart"]);
  });

  test("series: a this edit keeps each attendee's answer for that occurrence; a whole-series answer reaches exception rows", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId, org.owner.userId], ...weekly() });
    await answer(org.admin, master.id, { rsvp: "accepted" });
    await answer(org.owner, master.id, { rsvp: "declined", instanceStart: K[4] });
    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[4], title: "Platform standup (demo day)" }),
      200,
    );
    expect(rsvpOf(exception, org.admin.userId)).toBe("accepted");
    expect(rsvpOf(exception, org.owner.userId)).toBe("declined");

    await answer(org.owner, master.id, { rsvp: "tentative" });
    expect(rsvpOf(await getEvent(org.owner, exception.id), org.owner.userId)).toBe("tentative");
  });

  test("propose time: stored on the attendee and shown on reads; accepting clears it; bad ranges are 400 on /endAt", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { title: "Budget sync", attendeeIds: [org.admin.userId], ...timed("2027-01-06T14:00:00") });
    const proposal = { startAt: "2027-01-06T09:00:00.000Z", endAt: "2027-01-06T10:00:00.000Z" };
    const out = await json<Record<string, unknown>>(await propose(org.admin, ev.id, proposal), 200);
    expect(out).toEqual({ eventId: ev.id, instanceStart: null, userId: org.admin.userId, rsvp: "needs_action", proposedStartAt: proposal.startAt, proposedEndAt: proposal.endAt });
    const seen = (await getEvent(org.member, ev.id)).attendees.find((a) => a.userId === org.admin.userId);
    expect(seen).toMatchObject({ proposedStartAt: proposal.startAt, proposedEndAt: proposal.endAt });
    await json(await propose(org.admin, ev.id, proposal), 200);
    expect(count(await auditActions(target(), org.orgId), "calendar.time_proposed")).toBe(1);

    expect((await answer(org.admin, ev.id, { rsvp: "tentative" })).proposedStartAt).toBe(proposal.startAt);
    expect((await answer(org.admin, ev.id, { rsvp: "accepted" })).proposedStartAt).toBeNull();

    expect(await fieldsOf(await propose(org.admin, ev.id, { startAt: proposal.endAt, endAt: proposal.startAt }))).toEqual(["/endAt"]);
    expect(await fieldsOf(await propose(org.admin, ev.id, { startAt: proposal.startAt, endAt: "2027-01-13T09:00:01.000Z" }))).toEqual(["/endAt"]);
    expect(await fieldsOf(await propose(org.admin, ev.id, { startAt: "tomorrow", endAt: proposal.endAt }))).toEqual(["/startAt"]);
    await expectErrorEnvelope(await propose(org.member, ev.id, proposal), "conflict");
  });

  test("propose time on one occurrence shows on that occurrence only and keeps the answer", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId], ...weekly() });
    await answer(org.admin, master.id, { rsvp: "tentative" });
    const proposal = { startAt: "2027-01-18T07:00:00.000Z", endAt: "2027-01-18T08:00:00.000Z", instanceStart: K[2] };
    const out = await json<Record<string, unknown>>(await propose(org.admin, master.id, proposal), 200);
    expect(out).toMatchObject({ instanceStart: K[2], rsvp: "tentative", proposedStartAt: proposal.startAt });
    const occ = (await window(org.member)).filter((e) => e.seriesId === master.id);
    const mine = occ.map((e) => e.attendees.find((a) => a.userId === org.admin.userId)?.proposedStartAt ?? null);
    expect(mine).toEqual([null, null, proposal.startAt, null, null, null]);
    expect(occ.map((e) => rsvpOf(e, org.admin.userId))).toEqual(Array(6).fill("tentative"));
  });

  test("free/busy: a declined occurrence of an accepted series is free, an accepted occurrence of a declined series is busy", async () => {
    const org = await orgWithRoles(target());
    await team(org.owner, org.owner, [org.admin]);
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId], ...weekly() });
    const busyKeys = async () =>
      (await freeBusy(org.owner, [org.admin.userId], "2027-01-01T00:00:00.000Z", "2027-03-01T00:00:00.000Z"))[0].busy.map((b) => b.startAt);

    await answer(org.admin, master.id, { rsvp: "accepted" });
    await answer(org.admin, master.id, { rsvp: "declined", instanceStart: K[1] });
    expect(await busyKeys()).toEqual([K[0], K[2], K[3], K[4], K[5]]);

    await answer(org.admin, master.id, { rsvp: "declined" });
    await answer(org.admin, master.id, { rsvp: "accepted", instanceStart: K[3] });
    expect(await busyKeys()).toEqual([K[3]]);
  });

  test("reminderMinutes: stored and returned, inherited by occurrences, series-only, bounded, and refused on out-of-office", async () => {
    const org = await orgWithRoles(target());
    const single = await createEvent(org.member, { ...timed("2027-01-06T14:00:00") });
    expect(single.reminderMinutes).toBeNull();
    expect(Object.keys(single).sort()).toEqual(EVENT_KEYS);
    const master = await createEvent(org.member, { title: "Platform standup", reminderMinutes: 15, ...weekly() });
    expect(master.reminderMinutes).toBe(15);
    expect((await window(org.member)).filter((e) => e.seriesId === master.id).map((e) => e.reminderMinutes)).toEqual(Array(6).fill(15));

    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], title: "Standup (moved)" }),
      200,
    );
    expect(exception.reminderMinutes).toBe(15);
    expect((await getEvent(org.member, exception.id)).reminderMinutes).toBe(15);
    expect(await fieldsOf(await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[2], reminderMinutes: 5 }))).toEqual(["/reminderMinutes"]);
    expect(await fieldsOf(await call(org.member, "PATCH", `/v1/calendar/events/${exception.id}`, { reminderMinutes: 5 }))).toEqual(["/reminderMinutes"]);
    expect((await json<CalendarEvent>(await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "all", reminderMinutes: 0 }), 200)).reminderMinutes).toBe(0);

    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", reminderMinutes: 40_321, ...timed("2027-01-06T14:00:00") }))).toEqual(["/reminderMinutes"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", reminderMinutes: -1, ...timed("2027-01-06T14:00:00") }))).toEqual(["/reminderMinutes"]);
    expect((await createEvent(org.member, { reminderMinutes: 40_320, ...timed("2027-01-06T14:00:00") })).reminderMinutes).toBe(40_320);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "Leave", kind: "ooo", showAs: "ooo", reminderMinutes: 10, ...timed("2027-01-06T14:00:00") }))).toEqual(["/reminderMinutes"]);
    expect((await json<CalendarEvent>(await call(org.member, "PATCH", `/v1/calendar/events/${single.id}`, { reminderMinutes: 30 }), 200)).reminderMinutes).toBe(30);
    expect((await json<CalendarEvent>(await call(org.member, "PATCH", `/v1/calendar/events/${single.id}`, { reminderMinutes: null }), 200)).reminderMinutes).toBeNull();
  });

  test("conference guard order: a guest is 403 before the path is read, on every method and sub-path", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { attendeeIds: [org.guest.userId], ...timed("2027-01-06T14:00:00") });
    for (const id of [ev.id, "not-a-uuid"]) {
      await expectErrorEnvelope(await addMeeting(org.guest, id), "permission_denied");
      await expectErrorEnvelope(await removeMeeting(org.guest, id), "permission_denied");
      await expectErrorEnvelope(await api(target(), "GET", `/v1/calendar/events/${id}/conference`, { cookie: org.guest.cookie }), "permission_denied");
      await expectErrorEnvelope(await api(target(), "POST", `/v1/calendar/events/${id}/conference/extra`, { cookie: org.guest.cookie }), "permission_denied");
    }
    await expectErrorEnvelope(await addMeeting(org.member, "not-a-uuid"), "invalid_request");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/calendar/events/${ev.id}/conference`, { cookie: org.member.cookie }), "method_not_allowed");
    expect((await getEvent(org.member, ev.id)).conference).toBeNull();
  });

  test("Add Achilles Meeting provisions a meeting with the attendees, is idempotent, and only the organizer may add or remove it", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member", org.orgId);
    const ev = await createEvent(org.member, { title: unique("Quarterly vendor review"), attendeeIds: [org.admin.userId], ...timed(utcWallClock(24 * 60), 60, "UTC") });

    await expectErrorEnvelope(await addMeeting(org.admin, ev.id), "permission_denied");
    await expectErrorEnvelope(await addMeeting(outsider, ev.id), "not_found");
    const linked = await json<CalendarEvent>(await addMeeting(org.member, ev.id), 200);
    expect(Object.keys(linked).sort()).toEqual(EVENT_KEYS);
    const conf = linked.conference as unknown as AchillesConference;
    expect(Object.keys(conf).sort()).toEqual(["joinUrl", "meetingId", "provider"]);
    expect(conf.provider).toBe("achilles");
    expect(conf.joinUrl).toBe(`http://web.allowed.test/meetings/${conf.meetingId}`);
    expect((await json<CalendarEvent>(await addMeeting(org.member, ev.id), 200)).conference).toEqual(linked.conference);
    expect(count(await auditActions(target(), org.orgId), "calendar.conference_added")).toBe(2);

    const meeting = await readMeeting(target(), org.admin, conf.meetingId);
    expect(meeting.title).toBe(ev.title);
    expect(meeting.hostId).toBe(org.member.userId);
    expect(meeting.participants.map((p) => p.userId).sort()).toEqual([org.admin.userId, org.member.userId].sort());

    await expectErrorEnvelope(await removeMeeting(org.admin, ev.id), "permission_denied");
    expect((await removeMeeting(org.member, ev.id)).status).toBe(204);
    expect((await getEvent(org.member, ev.id)).conference).toBeNull();
    expect((await readMeeting(target(), org.member, conf.meetingId)).status).toBe("ended");
    expect((await removeMeeting(org.member, ev.id)).status).toBe(204);
  });

  test("Add Achilles Meeting on a series links every occurrence; an exception id, out-of-office or a cancelled event is refused", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId], ...weekly() });
    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], title: "Standup (moved)" }),
      200,
    );
    const linked = await json<CalendarEvent>(await addMeeting(org.member, master.id), 200);
    const listed = (await window(org.admin)).filter((e) => e.seriesId === master.id);
    expect(listed).toHaveLength(6);
    for (const e of listed) expect(e.conference).toEqual(linked.conference);
    expect((await addMeeting(org.member, exception.id)).status).toBe(400);

    const ooo = await createEvent(org.member, { title: "Leave", kind: "ooo", showAs: "ooo", ...timed("2027-01-06T14:00:00") });
    expect((await addMeeting(org.member, ooo.id)).status).toBe(400);
    const gone = await createEvent(org.member, { ...timed("2027-01-06T14:00:00") });
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${gone.id}`)).status).toBe(204);
    await expectErrorEnvelope(await addMeeting(org.member, gone.id), "conflict");
  });

  test("a linked meeting follows the event: new attendees join its roster, and clearing the link or cancelling the event ends it", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { title: "Design critique", attendeeIds: [org.admin.userId], ...timed(utcWallClock(24 * 60), 60, "UTC") });
    const conf = (await json<CalendarEvent>(await addMeeting(org.member, ev.id), 200)).conference as unknown as AchillesConference;

    await json(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { attendeeIds: [org.admin.userId, org.owner.userId] }), 200);
    const roster = (await readMeeting(target(), org.member, conf.meetingId)).participants.map((p) => p.userId).sort();
    expect(roster).toEqual([org.admin.userId, org.member.userId, org.owner.userId].sort());
    // Sending the stored link back unchanged is allowed.
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { conference: conf, title: "Design critique (round 2)" }), 200);
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { conference: null }), 200);
    expect((await readMeeting(target(), org.member, conf.meetingId)).status).toBe("ended");

    const second = await createEvent(org.member, { title: "Design critique", ...timed(utcWallClock(2 * 24 * 60), 60, "UTC") });
    const conf2 = (await json<CalendarEvent>(await addMeeting(org.member, second.id), 200)).conference as unknown as AchillesConference;
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${second.id}`)).status).toBe(204);
    expect((await readMeeting(target(), org.member, conf2.meetingId)).status).toBe("ended");
  });

  test("forgery: a client cannot write a conference that names a meetingId, other conference objects still pass", async () => {
    const org = await orgWithRoles(target());
    const forged = { provider: "achilles", meetingId: Bun.randomUUIDv7(), joinUrl: "http://web.allowed.test/meetings/x" };
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", conference: forged, ...timed("2027-01-06T14:00:00") }))).toEqual(["/conference"]);
    const ev = await createEvent(org.member, { conference: { provider: "achilles", label: "Weekly sync" }, ...timed("2027-01-06T14:00:00") });
    expect(await fieldsOf(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { conference: forged }))).toEqual(["/conference"]);
    const rowsAfter = await rows<{ n: number }>("SELECT count(*)::int AS n FROM meetings WHERE calendar_event_id = $1", ev.id);
    expect(rowsAfter[0].n).toBe(0);
  });

  test("a spawned server on a taken port fails instead of talking to whatever answers there", async () => {
    if (target().name !== "server") return;
    const impostor = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        new URL(request.url).pathname === "/health" ? new Response("impostor") : new Response("not found", { status: 404 }),
    });
    try {
      const attempt = spawnServer(target(), {}, { port: impostor.port });
      // On a pass this pushes nothing; on the old start it would hand back the impostor, so stop it.
      attempt.then((server) => spawned.push(server), () => {});
      await expect(attempt).rejects.toThrow(/failed to bind listener/);
    } finally {
      impostor.stop(true);
    }
  });

  test("without a media plane the conference routes answer 503 after the guest check and before the path is read", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { ...timed("2027-01-06T14:00:00") });
    const server = await spawnServer(target());
    spawned.push(server);
    const member = await signInOn(server, org.member);
    const guest = await signInOn(server, org.guest);
    const me = await json<{ capabilities: string[] }>(await api(server.target, "GET", "/v1/auth/me", { cookie: member.cookie }), 200);
    expect(me.capabilities).toEqual(expect.arrayContaining(["calendar.rsvp", "calendar.notifications"]));
    expect(me.capabilities).not.toContain("meetings");

    await expectErrorEnvelope(await api(server.target, "POST", `/v1/calendar/events/${ev.id}/conference`, { cookie: guest.cookie }), "permission_denied");
    for (const id of [ev.id, "not-a-uuid"]) {
      const res = await api(server.target, "POST", `/v1/calendar/events/${id}/conference`, { cookie: member.cookie });
      await expectErrorEnvelope(res, "unavailable");
      expect(res.headers.get("retry-after")).not.toBeNull();
      await expectErrorEnvelope(await api(server.target, "DELETE", `/v1/calendar/events/${id}/conference`, { cookie: member.cookie }), "unavailable");
    }
    expect((await getEvent(org.member, ev.id)).conference).toBeNull();
  });

  // Runs only when CONTRACT_LIVEKIT_URL names a reachable LiveKit (for example the w34-livekit container)
  // with CONTRACT_LIVEKIT_API_KEY and CONTRACT_LIVEKIT_API_SECRET: a server bound to that LiveKit
  // provisions the meeting, and the meeting's join hands out a token for the same LiveKit.
  test("with a real LiveKit media plane, Add Achilles Meeting provisions a meeting that can be joined", async () => {
    const url = process.env.CONTRACT_LIVEKIT_URL;
    if (target().name !== "server" || !url) return;
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { title: "Live media check", attendeeIds: [org.admin.userId], ...timed(utcWallClock(24 * 60), 60, "UTC") });
    const server = await spawnServer(target(), {
      ACHILLES_LIVEKIT_URL: url,
      ACHILLES_LIVEKIT_API_KEY: process.env.CONTRACT_LIVEKIT_API_KEY ?? "",
      ACHILLES_LIVEKIT_API_SECRET: process.env.CONTRACT_LIVEKIT_API_SECRET ?? "",
    });
    spawned.push(server);
    const member = await signInOn(server, org.member);
    const admin = await signInOn(server, org.admin);
    const linked = await json<CalendarEvent>(await api(server.target, "POST", `/v1/calendar/events/${ev.id}/conference`, { cookie: member.cookie }), 200);
    const conf = linked.conference as unknown as AchillesConference;
    expect(conf.provider).toBe("achilles");
    const joined = await json<{ token: string; serverUrl: string; roomName: string }>(
      await api(server.target, "POST", `/v1/meetings/${conf.meetingId}/join`, { cookie: admin.cookie, body: {} }),
      200,
    );
    expect(joined.token.split(".")).toHaveLength(3);
    expect(joined.roomName.length).toBeGreaterThan(0);
  });
});
