// Acceptance for joining a series meeting whose current occurrence is cancelled (docs/calendar-meetings.md
// "Meetings"): every occurrence shares the series meeting, so the server decides from the calendar which
// occurrence a join is for. Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, type CalendarEvent, timed, utcWallClock } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { join } from "./meetings-fixtures.ts";
import { api, json, orgWithRoles, type Person } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("meetings", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { addMeeting } = rsvpApi(target);

  /** A daily series in UTC that began yesterday; today's occurrence started 20 minutes ago and runs 60. */
  async function dailySeries(org: { member: Person; admin: Person }, title: string) {
    const todayStart = utcWallClock(-20);
    const yesterdayStart = `${new Date(Date.parse(`${todayStart}Z`) - 86_400_000).toISOString().slice(0, 16)}:00`;
    const master = await createEvent(org.member, {
      title,
      attendeeIds: [org.admin.userId],
      rrule: "FREQ=DAILY;COUNT=5",
      ...timed(yesterdayStart, 60, "UTC"),
    });
    const linked = await json<CalendarEvent>(await addMeeting(org.member, master.id), 200);
    const meetingId = (linked.conference as unknown as AchillesConference).meetingId;
    return { master, meetingId, todayKey: `${todayStart}.000Z` };
  }

  const joinRes = (who: Person, meetingId: string) =>
    api(target(), "POST", `/v1/meetings/${meetingId}/join`, { cookie: who.cookie, body: {} });

  test("a join during a cancelled occurrence is 409 meeting_occurrence_cancelled, for an attendee and the host", async () => {
    const org = await orgWithRoles(target());
    const { master, meetingId, todayKey } = await dailySeries(org, "Support rotation handover");
    const cancel = await call(org.member, "DELETE", `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(todayKey)}`);
    expect(cancel.status, await cancel.text()).toBe(204);

    await expectErrorEnvelope(await joinRes(org.admin, meetingId), "meeting_occurrence_cancelled");
    await expectErrorEnvelope(await joinRes(org.member, meetingId), "meeting_occurrence_cancelled");
  });

  test("the same series without a cancellation stays joinable during its occurrence", async () => {
    const org = await orgWithRoles(target());
    const { meetingId } = await dailySeries(org, "Warehouse stock review");
    await join(target(), org.member, meetingId);
    await join(target(), org.admin, meetingId);
  });

  test("after cancelling this and following occurrences, a join in today's old slot is 409 meeting_ended", async () => {
    const org = await orgWithRoles(target());
    const { master, meetingId, todayKey } = await dailySeries(org, "Mobile release triage");
    const cancel = await call(org.member, "DELETE", `/v1/calendar/events/${master.id}?editScope=following&instanceStart=${encodeURIComponent(todayKey)}`);
    expect(cancel.status, await cancel.text()).toBe(204);

    await expectErrorEnvelope(await joinRes(org.admin, meetingId), "meeting_ended");
  });
});
