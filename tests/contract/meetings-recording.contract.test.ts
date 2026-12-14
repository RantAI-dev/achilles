// Meeting recordings acceptance (W3-9): start/stop/list/download/delete, who may watch, the
// activeRecording embedding and the recording frames. One file on purpose: only one recording may
// run at a time in the whole database, and scripts/contract.sh runs files in parallel, so no
// second file may start recordings on the shared server. Every test ends its recording in
// `finally` (cleanupRecording) so one failure cannot cascade into 503s for the rest.
// The server/demo difference lives in one place: `finishRecording` in the fixtures file.
import { expect, setDefaultTimeout, test } from "bun:test";

import { openDm, type Conversation } from "./chat-fixtures.ts";
import { start, type Call } from "./calls-fixtures.ts";
import { EVIL_ORIGIN, freshIp } from "./fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { nextMeetingEvent, patchMeeting, postHostAction } from "./meetings-chat-helpers.ts";
import { create as createMeeting, event, join, participant, read, send, type MeetingDetail } from "./meetings-fixtures.ts";
import {
  ACTIVE_KEYS, auditCount, CHANGED_KEYS, cleanupRecording, connectLive, deleteRec, downloadRec,
  finishRecording, listRecs, liveMeeting, mp4Bytes, readyRecording, recPage, recordingBlobId,
  RECORDING_KEYS, type RecordingRec, startRec, stopRec, waitReady, type MeetingDetailR, type JoinR,
} from "./meetings-recording-fixtures.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { connect, type Socket } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

const INSTANT_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const path = (meetingId: string) => `/v1/meetings/${meetingId}/recordings`;
const stopPath = (meetingId: string, recordingId: string) => `${path(meetingId)}/${recordingId}/stop`;
const dlPath = (meetingId: string, recordingId: string) => `${path(meetingId)}/${recordingId}/download`;

function expectRecordingKeys(rec: RecordingRec): void {
  expectCamelCaseKeys(rec);
  expect(Object.keys(rec).sort()).toEqual(RECORDING_KEYS);
  expect(rec.contentType).toBe("video/mp4");
  expect(rec.startedAt).toMatch(INSTANT_AT);
  expect(rec.createdAt).toMatch(INSTANT_AT);
  expect(rec.updatedAt).toMatch(INSTANT_AT);
}

/** A call's meeting id, with `host` as its initiator and `other` as the callee. */
async function callMeeting(target: ContractTarget, host: Person, other: Person): Promise<string> {
  const res = await openDm(target, host, "dm", other.userId);
  expect([200, 201]).toContain(res.status);
  const conv = (await res.json()) as Conversation;
  const call = (await start(target, host, conv.id)) as Call;
  return call.meetingId;
}

describeContract("meetings.recording", (target) => {
  test("/v1/auth/me lists meetings.recording", async () => {
    const me = await person(target(), "member");
    const body = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: me.cookie }), 200);
    expect(body.capabilities).toContain("meetings.recording");
  });

  test("start: guards in order, 201 shape, already-active, busy across orgs, concurrent starts", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Recorded review", participantIds: [org.admin.userId, org.guest.userId],
    });
    let m5: { meeting: MeetingDetailR; roomName: string } | undefined;
    try {
      // 401 without a session; 403 from a foreign origin, before anything else.
      await expectErrorEnvelope(await api(target(), "POST", path(m1.id), { body: {} }), "unauthenticated");
      const evil = await target().fetch(path(m1.id), {
        method: "POST",
        headers: { origin: EVIL_ORIGIN, cookie: `achilles_session=${host.cookie}`, "content-type": "application/json", "x-forwarded-for": freshIp() },
        body: "{}",
      });
      await expectErrorEnvelope(evil, "permission_denied");

      await expectErrorEnvelope(await startRec(target(), host, "not-a-uuid", {}), "invalid_request");
      await expectErrorEnvelope(await startRec(target(), host, m1.id, { extra: 1 }), "invalid_request");
      await expectErrorEnvelope(await startRec(target(), org.owner, m1.id, {}), "not_found");
      await expectErrorEnvelope(await startRec(target(), org.admin, m1.id, {}), "permission_denied");

      const callId = await callMeeting(target(), host, org.admin);
      await expectErrorEnvelope(await startRec(target(), host, callId, {}), "conflict");
      await expectErrorEnvelope(await startRec(target(), org.admin, callId, {}), "permission_denied");
      await expectErrorEnvelope(await startRec(target(), org.guest, callId, {}), "not_found");

      const ended = await createMeeting(target(), host, { kind: "instant", title: "Already ended", participantIds: [] });
      await join(target(), host, ended.id);
      await json(await api(target(), "POST", `/v1/meetings/${ended.id}/end`, { cookie: host.cookie, body: {} }), 200);
      await expectErrorEnvelope(await startRec(target(), host, ended.id, {}), "meeting_ended");

      const idle = await createMeeting(target(), host, { kind: "scheduled", title: "Not yet live", participantIds: [] });
      await expectErrorEnvelope(await startRec(target(), host, idle.id, {}), "meeting_not_live");

      // Two starts at once on the one meeting: one 201 with exactly the contract's keys, one 409.
      const both = await Promise.all([startRec(target(), host, m1.id, {}), startRec(target(), host, m1.id, {})]);
      expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
      const won = both.find((res) => res.status === 201) as Response;
      const lost = both.find((res) => res.status === 409) as Response;
      await expectErrorEnvelope(lost, "recording_already_active");
      const rec = await json<RecordingRec>(won, 201);
      expectRecordingKeys(rec);
      expect(rec).toMatchObject({
        meetingId: m1.id, sessionNumber: 1, startedBy: host.userId,
        endedAt: null, endReason: null, durationSeconds: null, sizeBytes: null,
      });
      expect(["starting", "recording"]).toContain(rec.status);
      expect(await auditCount(target(), org.orgId, "meeting.recording_started", rec.id)).toBe(1);

      await expectErrorEnvelope(await startRec(target(), host, m1.id, {}), "recording_already_active");

      // A live meeting of another organization gets 503 recording_busy and stays live.
      const otherHost = await person(target(), "member");
      const other = await liveMeeting(target(), otherHost, { kind: "instant", title: "Other org", participantIds: [] });
      const busy = await startRec(target(), otherHost, other.meeting.id, {});
      expect(busy.headers.get("retry-after")).toBe("60");
      await expectErrorEnvelope(busy, "recording_busy");
      expect((await read(target(), otherHost, other.meeting.id)).status).toBe("live");

      // Finish the first recording so the one global slot is free, then race two meetings.
      await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1 });
      await waitReady(target(), host, m1.id, rec.id);

      m5 = await liveMeeting(target(), host, { kind: "scheduled", title: "Second meeting", participantIds: [] });
      const race = await Promise.all([
        startRec(target(), host, m1.id, {}),
        startRec(target(), host, m5.meeting.id, {}),
      ]);
      expect(race.map((res) => res.status).sort()).toEqual([201, 503]);
      const busyRace = race.find((res) => res.status === 503) as Response;
      expect(busyRace.headers.get("retry-after")).toBe("60");
      await expectErrorEnvelope(busyRace, "recording_busy");
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
      if (m5) await cleanupRecording(target(), host, m5.meeting.id, m5.roomName, org.orgId);
    }
  });
});
