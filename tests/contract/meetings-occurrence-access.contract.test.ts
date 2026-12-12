// Acceptance for who a series meeting lets in, and for a meeting that belongs to one occurrence only
// (docs/calendar-meetings.md "Calendar" and "Meetings"). Written by the lead before the build; do not edit to
// make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, type CalendarEvent, timed, utcWallClock } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { join, type MeetingDetail, read } from "./meetings-fixtures.ts";
import { allPages, api, json, orgWithRoles, type Person } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

const DAY_MS = 86_400_000;

describeContract("meetings", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { addMeeting, removeMeeting } = rsvpApi(target);

  /** A daily series of five in UTC that began yesterday. `key(1)` is today's occurrence, running now. */
  async function dailySeries(host: Person, title: string, attendeeIds: string[]) {
    const todayMs = Date.parse(`${utcWallClock(-20)}Z`);
    const key = (index: number) => new Date(todayMs + (index - 1) * DAY_MS).toISOString();
    const master = await createEvent(host, {
      title,
      attendeeIds,
      rrule: "FREQ=DAILY;COUNT=5",
      ...timed(key(0).slice(0, 19), 60, "UTC"),
    });
    return { master, key };
  }

  const meetingIdOf = (ev: CalendarEvent) => (ev.conference as unknown as AchillesConference | null)?.meetingId ?? null;

  async function linkSeries(host: Person, master: CalendarEvent): Promise<string> {
    const id = meetingIdOf(await json<CalendarEvent>(await addMeeting(host, master.id), 200));
    if (id === null) throw new Error("the series has no meeting");
    return id;
  }

  const patch = async (who: Person, id: string, body: Record<string, unknown>) =>
    json<CalendarEvent>(await call(who, "PATCH", `/v1/calendar/events/${id}`, body), 200);
  const patchThis = (who: Person, masterId: string, instanceStart: string, body: Record<string, unknown>) =>
    patch(who, masterId, { editScope: "this", instanceStart, ...body });
  const cancel = async (who: Person, masterId: string, query: string) => {
    const res = await call(who, "DELETE", `/v1/calendar/events/${masterId}?${query}`);
    expect(res.status, await res.text()).toBe(204);
  };
  const occurrence = (scope: "this" | "following", key: string) =>
    `editScope=${scope}&instanceStart=${encodeURIComponent(key)}`;
  const addOccurrenceMeeting = (who: Person, id: string, key?: string) =>
    api(
      target(),
      "POST",
      `/v1/calendar/events/${id}/conference/occurrence${key === undefined ? "" : `?instanceStart=${encodeURIComponent(key)}`}`,
      { cookie: who.cookie },
    );
  const joinRes = (who: Person, meetingId: string) =>
    api(target(), "POST", `/v1/meetings/${meetingId}/join`, { cookie: who.cookie, body: {} });

  /** The meeting link on each of the five occurrences, as `who` sees them. */
  async function linksSeenBy(who: Person, key: (index: number) => string): Promise<(string | null)[]> {
    const from = new Date(Date.parse(key(0)) - 3_600_000).toISOString();
    const to = new Date(Date.parse(key(4)) + 7_200_000).toISOString();
    const rows = await allPages<CalendarEvent>(target(), who.cookie, `/v1/calendar/events?fromAt=${from}&toAt=${to}`);
    return [0, 1, 2, 3, 4].map((i) => {
      const row = rows.find((ev) => ev.startAt === key(i));
      return row ? meetingIdOf(row) : null;
    });
  }
  const listed = async (who: Person, meetingId: string) =>
    (await allPages<MeetingDetail>(target(), who.cookie, "/v1/meetings", 100)).some((m) => m.id === meetingId);

  test("a person and a guest invited to one occurrence join the series meeting; nobody uninvited does", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Vendor contract review", [org.admin.userId]);
    const meetingId = await linkSeries(org.member, master);
    await patchThis(org.member, master.id, key(1), { attendeeIds: [org.admin.userId, org.owner.userId] });
    await patchThis(org.member, master.id, key(2), { attendeeIds: [org.admin.userId, org.guest.userId] });

    await join(target(), org.owner, meetingId);
    await join(target(), org.guest, meetingId);
    expect(await listed(org.owner, meetingId)).toBe(true);
    // The invited person sees one occurrence and no other.
    expect(await linksSeenBy(org.owner, key)).toEqual([null, meetingId, null, null, null]);
    const seen = await read(target(), org.member, meetingId);
    expect(seen.participants.map((p) => p.userId).sort()).toEqual(
      [org.member, org.admin, org.owner, org.guest].map((p) => p.userId).sort(),
    );

    const outsider = await orgWithRoles(target());
    await expectErrorEnvelope(await joinRes(outsider.owner, meetingId), "not_found");
  });

  test("access ends with the last standing invitation and not before", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Payroll migration check-in", [org.admin.userId]);
    const meetingId = await linkSeries(org.member, master);
    const both = [org.admin.userId, org.owner.userId];
    await patchThis(org.member, master.id, key(1), { attendeeIds: both });
    await patchThis(org.member, master.id, key(2), { attendeeIds: both });

    await patchThis(org.member, master.id, key(1), { attendeeIds: [org.admin.userId] });
    await join(target(), org.owner, meetingId);
    await cancel(org.member, master.id, occurrence("this", key(2)));
    await expectErrorEnvelope(await joinRes(org.owner, meetingId), "not_found");
    expect(await listed(org.owner, meetingId)).toBe(false);
    // A series attendee dropped from one occurrence is still invited to the rest.
    await patchThis(org.member, master.id, key(3), { attendeeIds: [] });
    await join(target(), org.admin, meetingId);
  });

  test("an all edit, or a split that resets the occurrence, ends that invitation", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Quarterly audit prep", [org.admin.userId]);
    const meetingId = await linkSeries(org.member, master);
    await patchThis(org.member, master.id, key(3), { attendeeIds: [org.admin.userId, org.owner.userId] });
    await join(target(), org.owner, meetingId);
    await cancel(org.member, master.id, occurrence("following", key(3)));
    await expectErrorEnvelope(await joinRes(org.owner, meetingId), "not_found");

    await patchThis(org.member, master.id, key(2), { attendeeIds: [org.admin.userId, org.guest.userId] });
    await join(target(), org.guest, meetingId);
    await patch(org.member, master.id, { editScope: "all", title: "Quarterly audit prep, room 4" });
    await expectErrorEnvelope(await joinRes(org.guest, meetingId), "not_found");
    await join(target(), org.admin, meetingId);
  });

  test("a host removal outlives another invitation, and the lobby holds a person added by one", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Claims backlog review", [org.admin.userId]);
    const meetingId = await linkSeries(org.member, master);
    await patchThis(org.member, master.id, key(1), { attendeeIds: [org.admin.userId, org.owner.userId] });
    await join(target(), org.member, meetingId);
    const control = (method: string, path: string, body: unknown) =>
      api(target(), method, `/v1/meetings/${meetingId}${path}`, { cookie: org.member.cookie, body });
    await json(await control("POST", `/participants/${org.owner.userId}/kick`, {}), 200);
    await patchThis(org.member, master.id, key(2), { attendeeIds: [org.admin.userId, org.owner.userId] });
    await expectErrorEnvelope(await joinRes(org.owner, meetingId), "meeting_rejected");

    await json(await control("PATCH", "", { isLobbyEnabled: true }), 200);
    await patchThis(org.member, master.id, key(3), { attendeeIds: [org.admin.userId, org.guest.userId] });
    await expectErrorEnvelope(await joinRes(org.guest, meetingId), "meeting_not_admitted");
  });

  test("a series meeting added after the invitation lets the invited person in", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Office move planning", [org.admin.userId]);
    await patchThis(org.member, master.id, key(1), { attendeeIds: [org.admin.userId, org.owner.userId] });
    const meetingId = await linkSeries(org.member, master);
    await join(target(), org.owner, meetingId);
  });

  test("a meeting turned on for one occurrence stays on that occurrence", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Store opening walkthrough", [org.admin.userId]);
    const on = await json<CalendarEvent>(await addOccurrenceMeeting(org.member, master.id, key(1)), 200);
    const own = meetingIdOf(on);
    expect(own).not.toBeNull();
    expect([on.seriesId, on.recurrenceInstanceStart]).toEqual([master.id, key(1)]);
    expect(await linksSeenBy(org.admin, key)).toEqual([null, own, null, null, null]);
    await join(target(), org.admin, own!);
    await expectErrorEnvelope(await joinRes(org.owner, own!), "not_found");

    // Asking again answers with the same meeting.
    const again = await json<CalendarEvent>(await addOccurrenceMeeting(org.member, master.id, key(1)), 200);
    expect([again.id, meetingIdOf(again)]).toEqual([on.id, own]);

    // A later series meeting reaches the other occurrences; removing it leaves the occurrence's own.
    const series = await linkSeries(org.member, master);
    expect(series).not.toBe(own);
    expect(await linksSeenBy(org.admin, key)).toEqual([series, own, series, series, series]);
    expect((await removeMeeting(org.member, master.id)).status).toBe(204);
    expect(await linksSeenBy(org.admin, key)).toEqual([null, own, null, null, null]);
    await expectErrorEnvelope(await joinRes(org.admin, series), "meeting_ended");
    await join(target(), org.admin, own!);
  });

  test("an occurrence's own meeting ends when it is turned off, cancelled or reset", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Supplier demo day", [org.admin.userId]);
    const turnOn = async (index: number) => {
      const ev = await json<CalendarEvent>(await addOccurrenceMeeting(org.member, master.id, key(index)), 200);
      return meetingIdOf(ev)!;
    };
    const off = await turnOn(1);
    await patchThis(org.member, master.id, key(1), { conference: null });
    await expectErrorEnvelope(await joinRes(org.admin, off), "meeting_ended");

    const cancelled = await turnOn(2);
    const reset = await turnOn(3);
    await cancel(org.member, master.id, occurrence("this", key(2)));
    await expectErrorEnvelope(await joinRes(org.admin, cancelled), "meeting_ended");
    await patch(org.member, master.id, { editScope: "all", title: "Supplier demo day, hall B" });
    await expectErrorEnvelope(await joinRes(org.admin, reset), "meeting_ended");
    expect(await linksSeenBy(org.admin, key)).toEqual([null, null, null, null, null]);
  });

  test("a live meeting of one occurrence runs on when that occurrence is cancelled", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Release readiness call", [org.admin.userId]);
    const own = meetingIdOf(
      await json<CalendarEvent>(await addOccurrenceMeeting(org.member, master.id, key(1)), 200),
    )!;
    await join(target(), org.member, own);
    await cancel(org.member, master.id, occurrence("this", key(1)));
    await join(target(), org.admin, own);
  });

  test("turning the meeting on for one occurrence refuses what it cannot address", async () => {
    const org = await orgWithRoles(target());
    const { master, key } = await dailySeries(org.member, "Facilities stand-up", [org.admin.userId, org.guest.userId]);
    const single = await createEvent(org.member, { title: "Lease signing", ...timed(utcWallClock(60), 30, "UTC") });
    const off = new Date(Date.parse(key(1)) + 60_000).toISOString();
    const stored = await patchThis(org.member, master.id, key(3), { title: "Facilities stand-up, east wing" });
    await expectErrorEnvelope(await addOccurrenceMeeting(org.guest, master.id, key(1)), "permission_denied");
    await expectErrorEnvelope(await addOccurrenceMeeting(org.admin, master.id, key(1)), "permission_denied");
    await expectErrorEnvelope(await addOccurrenceMeeting(org.owner, master.id, key(1)), "not_found");
    for (const [id, instanceStart] of [
      [single.id, key(1)],
      [stored.id, key(3)],
      [master.id, undefined],
      [master.id, "next Tuesday"],
      [master.id, off],
    ] as const) {
      await expectErrorEnvelope(await addOccurrenceMeeting(org.member, id, instanceStart), "invalid_request");
    }
    await cancel(org.member, master.id, occurrence("this", key(2)));
    await expectErrorEnvelope(await addOccurrenceMeeting(org.member, master.id, key(2)), "conflict");
    expect(await linksSeenBy(org.member, key)).toEqual([null, null, null, null, null]);
  });
});
