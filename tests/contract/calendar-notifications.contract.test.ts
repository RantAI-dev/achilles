// Contract for calendar notifications (docs/calendar-meetings.md "Calendar"): an attendee's answer or
// proposal notifies the organizer, and each event's reminder job notifies everyone still attending at
// the set time, once per occurrence, moves when the event moves and is gone after a cancel. Reminders are
// driven through the test-only scheduled-job endpoint. Written by the lead before the build; do not edit
// to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, type CalendarEvent, timed, unique, utcWallClock } from "./calendar-events-fixtures.ts";
import { advanceReminders, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { rows } from "./chat-fixtures.ts";
import { describeContract } from "./harness.ts";
import { listAllNotifications, type Notification, settle, waitForNotifications } from "./notify-fixtures.ts";
import { json, orgWithRoles, type Person } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

const K = ["2027-01-04T03:00:00.000Z", "2027-01-11T03:00:00.000Z", "2027-01-18T03:00:00.000Z"];
const weekly = (extra: Record<string, unknown> = {}) => ({ rrule: "FREQ=WEEKLY;COUNT=6", ...timed("2027-01-04T10:00:00"), ...extra });

describeContract("calendar.notifications", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { answer, propose } = rsvpApi(target);

  async function kinds(who: Person, kind: string): Promise<Notification[]> {
    return (await listAllNotifications(target(), who)).filter((n) => n.kind === kind);
  }
  async function waitKind(who: Person, kind: string, n = 1): Promise<Notification[]> {
    const list = await waitForNotifications(target(), who, (l) => l.filter((x) => x.kind === kind).length >= n);
    return list.filter((x) => x.kind === kind);
  }
  // The job and outbox rows are PostgreSQL; on the demo the notifications they lead to carry the same
  // checks (as in chat-messages D6).
  const onServer = () => target().name === "server";
  async function jobs(eventId: string): Promise<{ status: string; run_at: string }[]> {
    return rows<{ status: string; run_at: string }>(
      "SELECT status, to_char(run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS run_at FROM scheduled_jobs WHERE kind = 'calendar.reminder' AND dedupe_key = $1 ORDER BY created_at, id",
      eventId,
    );
  }
  /** A timed UTC event starting `minutes` from now (to the minute) with a reminder `reminder` minutes before. */
  const soon = (minutes: number, reminder: number, extra: Record<string, unknown> = {}) => ({
    ...timed(utcWallClock(minutes), 60, "UTC"),
    reminderMinutes: reminder,
    ...extra,
  });

  test("an attendee's answer notifies the organizer, and a changed answer updates the same unread notification", async () => {
    const org = await orgWithRoles(target());
    const title = unique("Vendor contract review");
    const ev = await createEvent(org.member, { title, attendeeIds: [org.admin.userId], ...timed("2027-01-06T14:00:00") });

    await answer(org.admin, ev.id, { rsvp: "accepted" });
    const [first] = await waitKind(org.member, "calendar_rsvp");
    expect(first).toMatchObject({
      source: "calendar", actorId: org.admin.userId, recipientId: org.member.userId, isRead: false,
      target: { type: "calendar_event", id: ev.id, parentId: null }, preview: `Accepted: ${title}`,
    });

    await answer(org.admin, ev.id, { rsvp: "declined" });
    const list = await waitForNotifications(target(), org.member, (l) => l.some((n) => n.kind === "calendar_rsvp" && n.preview === `Declined: ${title}`));
    expect(list.filter((n) => n.kind === "calendar_rsvp")).toHaveLength(1);
    expect(await kinds(org.admin, "calendar_rsvp")).toEqual([]);
  });

  test("a proposed time notifies the organizer with its own kind", async () => {
    const org = await orgWithRoles(target());
    const title = unique("Budget sync");
    const ev = await createEvent(org.member, { title, attendeeIds: [org.admin.userId], ...timed("2027-01-06T14:00:00") });
    await json(await propose(org.admin, ev.id, { startAt: "2027-01-06T09:00:00.000Z", endAt: "2027-01-06T10:00:00.000Z" }), 200);
    const [note] = await waitKind(org.member, "calendar_time_proposed");
    expect(note).toMatchObject({
      source: "calendar", actorId: org.admin.userId, target: { type: "calendar_event", id: ev.id, parentId: null },
      preview: `New time proposed: ${title}`,
    });
  });

  test("answers on a series target the master, and answers on an exception target the exception under its master", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", attendeeIds: [org.admin.userId], ...weekly() });
    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], title: "Platform standup (moved)" }),
      200,
    );
    await answer(org.admin, master.id, { rsvp: "tentative", instanceStart: K[2] });
    await answer(org.admin, exception.id, { rsvp: "declined" });
    const notes = await waitKind(org.member, "calendar_rsvp", 2);
    expect(notes.map((n) => n.target).sort((a, b) => (a?.id ?? "").localeCompare(b?.id ?? ""))).toEqual(
      [{ type: "calendar_event", id: master.id, parentId: null }, { type: "calendar_event", id: exception.id, parentId: master.id }]
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  test("a reminder fires at the set time for the organizer and every attendee still going, and two sweepers deliver it once", async () => {
    const org = await orgWithRoles(target());
    const title = unique("Quarterly vendor review");
    const ev = await createEvent(org.member, { title, attendeeIds: [org.admin.userId, org.owner.userId], ...soon(30, 10) });
    await answer(org.admin, ev.id, { rsvp: "accepted" });
    await answer(org.owner, ev.id, { rsvp: "declined" });
    if (onServer()) expect((await jobs(ev.id)).map((j) => j.status)).toEqual(["pending"]);

    await advanceReminders(target(), org.orgId, 18 * 60);
    await settle(target());
    expect(await kinds(org.member, "calendar_reminder")).toEqual([]);

    await Promise.all([advanceReminders(target(), org.orgId, 21 * 60), advanceReminders(target(), org.orgId, 21 * 60)]);
    for (const who of [org.member, org.admin]) {
      const [note] = await waitKind(who, "calendar_reminder");
      expect(note).toMatchObject({ source: "calendar", actorId: null, preview: title, target: { type: "calendar_event", id: ev.id, parentId: null } });
    }
    await settle(target());
    expect(await kinds(org.member, "calendar_reminder")).toHaveLength(1);
    expect(await kinds(org.admin, "calendar_reminder")).toHaveLength(1);
    expect(await kinds(org.owner, "calendar_reminder")).toEqual([]);
    if (onServer()) {
      const outbox = await rows<{ n: number }>(
        "SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'calendar.reminder_due' AND aggregate_id = $1",
        ev.id,
      );
      expect(outbox[0].n).toBe(2);
      expect((await jobs(ev.id)).map((j) => j.status)).toEqual(["completed"]);
    }
  });

  test("a reminder moves when the event moves and is gone after a cancel", async () => {
    const org = await orgWithRoles(target());
    const moved = await createEvent(org.member, { title: unique("Design critique"), ...soon(30, 10) });
    const before = onServer() ? (await jobs(moved.id))[0].run_at : "";
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${moved.id}`, { startLocal: utcWallClock(90) }), 200);
    if (onServer()) {
      const after = await jobs(moved.id);
      expect(after.map((j) => j.status)).toEqual(["pending"]);
      expect(Date.parse(after[0].run_at) - Date.parse(before)).toBeGreaterThanOrEqual(59 * 60_000);
    }

    const cancelled = await createEvent(org.member, { title: unique("Hiring sync"), ...soon(30, 10) });
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${cancelled.id}`)).status).toBe(204);
    if (onServer()) expect((await jobs(cancelled.id)).map((j) => j.status)).toEqual(["cancelled"]);

    await advanceReminders(target(), org.orgId, 21 * 60);
    await settle(target());
    expect(await kinds(org.member, "calendar_reminder")).toEqual([]);

    await advanceReminders(target(), org.orgId, 81 * 60);
    const notes = await waitKind(org.member, "calendar_reminder");
    expect(notes.map((n) => n.target?.id)).toEqual([moved.id]);
  });

  test("a series reminds once per occurrence and reschedules itself; an attendee added to one occurrence gets that reminder", async () => {
    const org = await orgWithRoles(target());
    const title = unique("Morning ops check");
    const master = await createEvent(org.member, { title, attendeeIds: [org.admin.userId], rrule: "FREQ=DAILY;COUNT=3", ...soon(30, 10) });
    const first = master.startAt as string;
    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: first, attendeeIds: [org.admin.userId, org.owner.userId] }),
      200,
    );

    await advanceReminders(target(), org.orgId, 21 * 60);
    await waitKind(org.admin, "calendar_reminder");
    const [ownerNote] = await waitKind(org.owner, "calendar_reminder");
    expect(ownerNote.target).toEqual({ type: "calendar_event", id: exception.id, parentId: master.id });
    if (onServer()) {
      const pending = (await jobs(master.id)).filter((j) => j.status === "pending");
      expect(pending).toHaveLength(1);
      expect(Date.parse(pending[0].run_at)).toBe(Date.parse(first) + 86_400_000 - 10 * 60_000);
    }

    await advanceReminders(target(), org.orgId, 24 * 3600 + 21 * 60);
    await waitKind(org.admin, "calendar_reminder", 2);
    await settle(target());
    expect(await kinds(org.admin, "calendar_reminder")).toHaveLength(2);
    expect(await kinds(org.owner, "calendar_reminder")).toHaveLength(1);
    expect((await kinds(org.admin, "calendar_reminder")).map((n) => n.target?.id)).toEqual(expect.arrayContaining([exception.id, master.id]));
  });
});
