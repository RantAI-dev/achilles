// Contract for profile availability reading the live meeting port: a teammate connected to a live
// meeting is in_meeting, ahead of a busy event, and goes back to busy once they leave. Runs on the
// noop media plane, where the server binds the PostgreSQL port that meetings use.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, timed, utcWallClock } from "./calendar-events-fixtures.ts";
import { describeContract } from "./harness.ts";
import { create, event, join, read, send } from "./meetings-fixtures.ts";
import { orgWithRoles, person } from "./org-fixtures.ts";

setDefaultTimeout(30_000);

describeContract("calendar.events", (target) => {
  const { createEvent, availability, team } = calendarApi(target);

  test("availability: a teammate connected to a live meeting is in_meeting, and busy again after leaving", async () => {
    const org = await orgWithRoles(target());
    const viewer = await person(target(), "member", org.orgId);
    const host = await person(target(), "member", org.orgId);
    await team(org.owner, viewer, [host]);
    await createEvent(host, timed(utcWallClock(-30), 120, "UTC"));
    expect(await availability(viewer, host.userId)).toBe("busy");

    const m = await create(target(), host, { kind: "instant", title: "Quarterly vendor review", participantIds: [] });
    const j = await join(target(), host, m.id);
    await send(target(), event("participant_joined", j.roomName, { sid: "PA_vendor_review", identity: j.identity }));
    expect((await read(target(), host, m.id)).status).toBe("live");
    expect(await availability(viewer, host.userId)).toBe("in_meeting");

    await send(target(), event("participant_left", j.roomName, { sid: "PA_vendor_review", identity: j.identity }));
    expect(await availability(viewer, host.userId)).toBe("busy");
  });
});
