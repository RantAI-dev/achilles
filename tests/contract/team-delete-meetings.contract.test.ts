// Deleting a team deletes its calendar events and ends their meetings on both doors: an idle
// meeting ends with `event_cancelled`, a live call runs on and ends for good when it closes,
// and events of another team or personal events keep their meetings open.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, timed, utcWallClock } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { join, type MeetingDetail, read } from "./meetings-fixtures.ts";
import { allPages, json, orgWithRoles, type Person } from "./org-fixtures.ts";
import { connect, type Frame } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("teams", (target) => {
  const { call, createEvent, team } = calendarApi(target);
  const { addMeeting } = rsvpApi(target);

  async function teamEventWithMeeting(
    host: Person,
    title: string,
    teamId: string,
    attendeeIds: string[],
  ): Promise<{ eventId: string; meetingId: string }> {
    const ev = await createEvent(host, {
      title,
      layer: "team",
      teamId,
      attendeeIds,
      ...timed(utcWallClock(120), 60, "UTC"),
    });
    const linked = await json<{ conference: AchillesConference | null }>(await addMeeting(host, ev.id), 200);
    const meetingId = linked.conference?.meetingId ?? null;
    if (meetingId === null) throw new Error("the event has no meeting");
    return { eventId: ev.id, meetingId };
  }

  async function personalEventWithMeeting(
    host: Person,
    title: string,
    attendeeIds: string[],
  ): Promise<{ eventId: string; meetingId: string }> {
    const ev = await createEvent(host, {
      title,
      attendeeIds,
      ...timed(utcWallClock(120), 60, "UTC"),
    });
    const linked = await json<{ conference: AchillesConference | null }>(await addMeeting(host, ev.id), 200);
    const meetingId = linked.conference?.meetingId ?? null;
    if (meetingId === null) throw new Error("the event has no meeting");
    return { eventId: ev.id, meetingId };
  }

  async function deleteTeam(admin: Person, teamId: string): Promise<void> {
    const res = await call(admin, "DELETE", `/v1/teams/${teamId}`);
    expect(res.status, await res.text()).toBe(204);
  }

  async function runMeetingNotices(orgId: string): Promise<void> {
    await target().fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 0, kind: "meetings.calendar_notice" });
  }

  const listed = async (who: Person, meetingId: string): Promise<MeetingDetail> => {
    const rows = await allPages<MeetingDetail>(target(), who.cookie, "/v1/meetings", 100);
    const found = rows.find((m) => m.id === meetingId);
    if (!found) throw new Error("the meeting is not in the list");
    return found;
  };

  const endedWith = (meetingId: string, endReason: string) => (frame: Frame): boolean => {
    if (frame.type !== "event") return false;
    const event = frame.event as {
      type?: unknown;
      data?: { meetingId?: unknown; status?: unknown; endReason?: unknown };
    };
    return (
      event.type === "meeting.status_changed" &&
      event.data?.meetingId === meetingId &&
      event.data?.status === "ended" &&
      event.data?.endReason === endReason
    );
  };

  const frameData = (frame: Frame): Record<string, unknown> =>
    (frame.event as { data: Record<string, unknown> }).data;

  test("deleting the team ends an idle meeting of its event with event_cancelled, in the list, the detail and the frame", async () => {
    const org = await orgWithRoles(target());
    const teamId = await team(org.admin, org.member, [org.admin]);
    const { eventId, meetingId } = await teamEventWithMeeting(org.member, "Team budget review", teamId, [org.admin.userId]);
    const hostSocket = await connect(target(), org.member);
    const attendeeSocket = await connect(target(), org.admin);
    try {
      await deleteTeam(org.admin, teamId);

      const hostFrame = frameData(await hostSocket.next(endedWith(meetingId, "event_cancelled"), 10_000));
      const attendeeFrame = frameData(await attendeeSocket.next(endedWith(meetingId, "event_cancelled"), 10_000));
      for (const data of [hostFrame, attendeeFrame]) {
        expect(data).toMatchObject({ meetingId, status: "ended", startedAt: null, endReason: "event_cancelled" });
      }

      const hostDetail = await read(target(), org.member, meetingId);
      const attendeeDetail = await read(target(), org.admin, meetingId);
      const hostListed = await listed(org.member, meetingId);
      const attendeeListed = await listed(org.admin, meetingId);
      for (const seen of [hostDetail, attendeeDetail, hostListed, attendeeListed]) {
        expect(seen).toMatchObject({ status: "ended", endReason: "event_cancelled" });
      }
      expect(hostFrame.endReason).toBe(hostDetail.endReason);
      expect(attendeeFrame.endReason).toBe(attendeeListed.endReason);

      await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/events/${eventId}`), "not_found");
    } finally {
      hostSocket.close();
      attendeeSocket.close();
    }
  });

  test("a live meeting of a team event runs on after the delete and ends for good with host_ended", async () => {
    const org = await orgWithRoles(target());
    const teamId = await team(org.admin, org.member, [org.admin]);
    const { meetingId } = await teamEventWithMeeting(org.member, "Team vendor kickoff", teamId, [org.admin.userId]);
    await join(target(), org.member, meetingId);

    await deleteTeam(org.admin, teamId);
    await runMeetingNotices(org.orgId);

    expect(await read(target(), org.member, meetingId)).toMatchObject({ status: "live", endReason: null });
    expect(await read(target(), org.admin, meetingId)).toMatchObject({ status: "live", endReason: null });

    // Another attendee can still join the call that runs on.
    await join(target(), org.admin, meetingId);

    const ended = await json<MeetingDetail>(
      await call(org.member, "POST", `/v1/meetings/${meetingId}/end`, {}),
      200,
    );
    expect(ended).toMatchObject({ status: "ended", endReason: "host_ended" });
    expect(await read(target(), org.admin, meetingId)).toMatchObject({ status: "ended", endReason: "host_ended" });
    expect(await listed(org.admin, meetingId)).toMatchObject({ status: "ended", endReason: "host_ended" });

    await expectErrorEnvelope(
      await call(org.admin, "POST", `/v1/meetings/${meetingId}/join`, {}),
      "meeting_ended",
    );
  });

  test("an event of another team and a personal event keep their meetings open", async () => {
    const org = await orgWithRoles(target());
    const deletedTeamId = await team(org.admin, org.member, [org.admin]);
    const keptTeamId = await team(org.admin, org.member, [org.admin]);
    const own = await teamEventWithMeeting(org.member, "Deleted team sync", deletedTeamId, [org.admin.userId]);
    const otherTeam = await teamEventWithMeeting(org.member, "Kept team sync", keptTeamId, [org.admin.userId]);
    const personal = await personalEventWithMeeting(org.member, "Personal sync", [org.admin.userId]);

    await deleteTeam(org.admin, deletedTeamId);
    await runMeetingNotices(org.orgId);

    expect(await read(target(), org.member, own.meetingId)).toMatchObject({ status: "ended", endReason: "event_cancelled" });
    for (const kept of [otherTeam, personal]) {
      expect(await read(target(), org.member, kept.meetingId)).toMatchObject({ status: "idle", endReason: null });
      expect(await read(target(), org.admin, kept.meetingId)).toMatchObject({ status: "idle", endReason: null });
      const event = await json<{ id: string }>(await call(org.member, "GET", `/v1/calendar/events/${kept.eventId}`), 200);
      expect(event.id).toBe(kept.eventId);
    }
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/events/${own.eventId}`), "not_found");
  });
});
