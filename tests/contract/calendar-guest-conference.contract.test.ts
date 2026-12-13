// A guest organizer and the meeting of their own event (docs/calendar-meetings.md "Calendar"):
// DELETE /conference follows the rule PATCH { conference: null } has, so a guest may take the meeting
// off an event they organize. Every other conference request of a guest stays 403 and names nothing.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, timed } from "./calendar-events-fixtures.ts";
import { rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { orgWithRoles } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("calendar.rsvp", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { addMeeting, removeMeeting } = rsvpApi(target);

  test("a guest removes the meeting of an event they organize by DELETE as by PATCH, and never adds one", async () => {
    const org = await orgWithRoles(target());
    const own = await createEvent(org.guest, { title: "Onboarding questions", ...timed("2027-01-06T14:00:00") });
    expect((await call(org.guest, "PATCH", `/v1/calendar/events/${own.id}`, { conference: null })).status).toBe(200);
    expect((await removeMeeting(org.guest, own.id)).status).toBe(204);
    await expectErrorEnvelope(await addMeeting(org.guest, own.id), "permission_denied");
  });

  test("a guest organizer's DELETE reads the id in any case and opens no other conference path", async () => {
    const org = await orgWithRoles(target());
    const own = await createEvent(org.guest, { title: "Onboarding questions", ...timed("2027-01-06T14:00:00") });
    expect((await removeMeeting(org.guest, own.id.toUpperCase())).status).toBe(204);
    for (const rest of ["/", "/occurrence", "/occurrence?instanceStart=2027-01-06T14:00:00.000Z"]) {
      const res = await call(org.guest, "DELETE", `/v1/calendar/events/${own.id}/conference${rest}`);
      await expectErrorEnvelope(res, "permission_denied");
    }
  });

  test("a guest who does not organize the event gets the same 403, whether it exists or not", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const invited = await createEvent(org.member, { attendeeIds: [org.guest.userId], ...timed("2027-01-06T14:00:00") });
    const hidden = await createEvent(org.member, { ...timed("2027-01-06T16:00:00") });
    const foreign = await createEvent(other.guest, { ...timed("2027-01-06T14:00:00") });
    for (const id of [invited.id, hidden.id, foreign.id, Bun.randomUUIDv7(), "not-a-uuid"]) {
      await expectErrorEnvelope(await removeMeeting(org.guest, id), "permission_denied");
    }
  });
});
