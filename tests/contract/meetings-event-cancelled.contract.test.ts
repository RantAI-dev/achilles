// A meeting that never ran because its calendar event was cancelled reads `event_cancelled`,
// not `host_ended`, on both doors: in the list, in the detail and in the live
// `meeting.status_changed` frame, for host and attendee. A meeting live at the cancel keeps
// its own end reason when it closes, and removing only the meeting link keeps `host_ended`.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, timed, utcWallClock } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { describeContract } from "./harness.ts";
import { join, type MeetingDetail, read } from "./meetings-fixtures.ts";
import { allPages, json, orgWithRoles, type Person } from "./org-fixtures.ts";
import { connect, type Frame } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("meetings", (target) => {
  const { call, createEvent } = calendarApi(target);
  const { addMeeting, removeMeeting } = rsvpApi(target);

  async function eventWithMeeting(host: Person, title: string, attendeeIds: string[]): Promise<{ eventId: string; meetingId: string }> {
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

  async function cancelEvent(host: Person, eventId: string): Promise<void> {
    const res = await call(host, "DELETE", `/v1/calendar/events/${eventId}`);
    expect(res.status, await res.text()).toBe(204);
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

  test("cancelling the event before its meeting runs reads event cancelled, in the list, the detail and the frame", async () => {
    const org = await orgWithRoles(target());
    const { eventId, meetingId } = await eventWithMeeting(org.member, "Board budget review", [org.admin.userId]);
    const hostSocket = await connect(target(), org.member);
    const attendeeSocket = await connect(target(), org.admin);
    try {
      await cancelEvent(org.member, eventId);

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
      // The frame answers exactly what the reads answer.
      expect(hostFrame.endReason).toBe(hostDetail.endReason);
      expect(attendeeFrame.endReason).toBe(attendeeListed.endReason);
    } finally {
      hostSocket.close();
      attendeeSocket.close();
    }
  });

  test("a meeting live when its event is cancelled shows no end reason, then ends by host with host_ended", async () => {
    const org = await orgWithRoles(target());
    const { eventId, meetingId } = await eventWithMeeting(org.member, "Vendor onboarding kickoff", [org.admin.userId]);
    await join(target(), org.member, meetingId);

    await cancelEvent(org.member, eventId);
    expect(await read(target(), org.member, meetingId)).toMatchObject({ status: "live", endReason: null });
    expect(await read(target(), org.admin, meetingId)).toMatchObject({ status: "live", endReason: null });

    const ended = await json<MeetingDetail>(
      await call(org.member, "POST", `/v1/meetings/${meetingId}/end`, {}),
      200,
    );
    expect(ended).toMatchObject({ status: "ended", endReason: "host_ended" });
    expect(await read(target(), org.admin, meetingId)).toMatchObject({ status: "ended", endReason: "host_ended" });
    expect(await listed(org.admin, meetingId)).toMatchObject({ status: "ended", endReason: "host_ended" });
  });

  test("a meeting live when its event is cancelled ends empty when nobody stays in it", async () => {
    const org = await orgWithRoles(target());
    const { eventId, meetingId } = await eventWithMeeting(org.member, "Support escalation bridge", [org.admin.userId]);
    await join(target(), org.member, meetingId);

    await cancelEvent(org.member, eventId);
    expect(await read(target(), org.member, meetingId)).toMatchObject({ status: "live", endReason: null });

    await target().fixtures.advanceScheduledJobs({ orgId: org.orgId, advanceSeconds: 61, kind: "meetings.reap" });
    expect(await read(target(), org.member, meetingId)).toMatchObject({ status: "ended", endReason: "empty" });
    expect(await read(target(), org.admin, meetingId)).toMatchObject({ status: "ended", endReason: "empty" });
  });

  test("removing the meeting link from an idle meeting reads host_ended, in the frame and the reads", async () => {
    const org = await orgWithRoles(target());
    const { eventId, meetingId } = await eventWithMeeting(org.member, "Lease negotiation", [org.admin.userId]);
    const attendeeSocket = await connect(target(), org.admin);
    try {
      expect((await removeMeeting(org.member, eventId)).status).toBe(204);

      const data = frameData(await attendeeSocket.next(endedWith(meetingId, "host_ended"), 10_000));
      expect(data).toMatchObject({ meetingId, status: "ended", startedAt: null, endReason: "host_ended" });
      expect(await read(target(), org.admin, meetingId)).toMatchObject({ status: "ended", endReason: "host_ended" });
      expect(await listed(org.member, meetingId)).toMatchObject({ status: "ended", endReason: "host_ended" });
    } finally {
      attendeeSocket.close();
    }
  });
});
