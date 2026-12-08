// Parity between the web's RRULE expander (apps/web/src/lib/rrule, which the Calendar view and the
// demo transport use) and a target's window read, for a weekly series across a DST change
// (docs/calendar-meetings.md "Calendar"). Runs against the server and, once `calendar.recurrence` is
// migrated, the demo transport. Written by the lead before the build; do not edit to make it pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { expandRule, parseRule, type SeriesStart } from "../../apps/web/src/lib/rrule";
import { calendarApi, type CalendarEvent, timed } from "./calendar-events-fixtures.ts";
import { describeContract } from "./harness.ts";
import { allPages, orgWithRoles } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("calendar.recurrence", (target) => {
  const { createEvent } = calendarApi(target);

  test("a weekly series across the New York spring change: the web expander and the window read give the same occurrences", async () => {
    const org = await orgWithRoles(target());
    const rrule = "FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6";
    const body = timed("2027-03-08T09:00:00", 45, "America/New_York");
    const master = await createEvent(org.member, { title: "Design review", ...body, rrule });

    const window = { fromAt: "2027-03-01T00:00:00.000Z", toAt: "2027-04-01T00:00:00.000Z" };
    const read = await allPages<CalendarEvent>(
      target(),
      org.member.cookie,
      `/v1/calendar/events?${new URLSearchParams(window).toString()}`,
    );
    const fromServer = read.filter((e) => e.seriesId === master.id).map((e) => [e.startAt, e.endAt]);

    const start: SeriesStart = { kind: "timed", startLocal: "2027-03-08T09:00:00", timeZone: "America/New_York", durationMinutes: 45 };
    const parsed = parseRule(rrule, start, false);
    if (!parsed.ok) throw new Error(`fixture rule rejected: ${parsed.code}`);
    const fromWeb = expandRule(parsed.rule, start, window).map((o) => ("startAt" in o ? [o.startAt, o.endAt] : [o.startOn, o.endOn]));

    // 09:00 EST is 14:00Z until Sunday 14 March, then 09:00 EDT is 13:00Z.
    const expected = [
      ["2027-03-08T14:00:00.000Z", "2027-03-08T14:45:00.000Z"],
      ["2027-03-11T14:00:00.000Z", "2027-03-11T14:45:00.000Z"],
      ["2027-03-15T13:00:00.000Z", "2027-03-15T13:45:00.000Z"],
      ["2027-03-18T13:00:00.000Z", "2027-03-18T13:45:00.000Z"],
      ["2027-03-22T13:00:00.000Z", "2027-03-22T13:45:00.000Z"],
      ["2027-03-25T13:00:00.000Z", "2027-03-25T13:45:00.000Z"],
    ];
    expect(fromServer).toEqual(expected);
    expect(fromWeb).toEqual(expected);
  });
});
