// Meeting recordings acceptance (W3-9): start/stop/list/download/delete, who may watch, the
// activeRecording embedding and the recording frames. One file on purpose: only one recording may
// run at a time in the whole database, and scripts/contract.sh runs files in parallel, so no
// second file may start recordings on the shared server. Every test ends its recording in
// `finally` (cleanupRecording) so one failure cannot cascade into 503s for the rest.
// The server/demo difference lives in one place: `finishRecording` in the fixtures file.
import { expect, setDefaultTimeout, test } from "bun:test";

import { calendarApi, type CalendarEvent, timed } from "./calendar-events-fixtures.ts";
import { type AchillesConference, rsvpApi } from "./calendar-rsvp-fixtures.ts";
import { openDm, type Conversation } from "./chat-fixtures.ts";
import { start, type Call } from "./calls-fixtures.ts";
import { EVIL_ORIGIN, freshIp } from "./fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { nextMeetingEvent, patchMeeting, postHostAction } from "./meetings-chat-helpers.ts";
import { create as createMeeting, event, join, read, send, type MeetingDetail } from "./meetings-fixtures.ts";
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

  test("stop: host only, 404s, idempotent stopping with one audit row, 409 after it ended; ending the meeting stops it", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Stop me", participantIds: [org.admin.userId],
    });
    const { meeting: m2 } = await liveMeeting(target(), host, { kind: "scheduled", title: "Other meeting", participantIds: [] });
    try {
      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      await expectErrorEnvelope(await stopRec(target(), org.admin, m1.id, rec.id, {}), "permission_denied");
      await expectErrorEnvelope(await stopRec(target(), host, m1.id, Bun.randomUUIDv7(), {}), "not_found");
      await expectErrorEnvelope(await stopRec(target(), host, m2.id, rec.id, {}), "not_found");
      const callId = await callMeeting(target(), host, org.admin);
      await expectErrorEnvelope(await stopRec(target(), host, callId, Bun.randomUUIDv7(), {}), "conflict");

      const stopping = await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      expectRecordingKeys(stopping);
      expect(stopping.status).toBe("stopping");
      const again = await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      expect(again.status).toBe("stopping");
      expect(await auditCount(target(), org.orgId, "meeting.recording_stopped", rec.id)).toBe(1);

      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1 });
      const ready = await waitReady(target(), host, m1.id, rec.id);
      expect(ready.endReason).toBe("host_stopped");
      await expectErrorEnvelope(await stopRec(target(), host, m1.id, rec.id, {}), "recording_not_active");

      // Ending the meeting stops its recording with meeting_ended; stop stays 200 while stopping.
      const rec2 = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      await json(await api(target(), "POST", `/v1/meetings/${m1.id}/end`, { cookie: host.cookie, body: {} }), 200);
      const halted = (await recPage(target(), host, m1.id)).data.find((row) => row.id === rec2.id);
      expect(halted).toMatchObject({ status: "stopping", endReason: "meeting_ended" });
      expect((await json<RecordingRec>(await stopRec(target(), host, m1.id, rec2.id, {}), 200)).status).toBe("stopping");
      await finishRecording(target(), { orgId: org.orgId, recordingId: rec2.id, roomName: room1 });
      expect(await waitReady(target(), host, m1.id, rec2.id)).toMatchObject({ status: "ready", endReason: "meeting_ended" });
      await expectErrorEnvelope(await stopRec(target(), host, m1.id, rec2.id, {}), "recording_not_active");
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("delete: host only, 409 while recording, stopping and processing, 204, gone, second 404, one audit row", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Delete me", participantIds: [org.admin.userId],
    });
    try {
      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      await expectErrorEnvelope(await deleteRec(target(), org.admin, m1.id, rec.id), "permission_denied");
      await expectErrorEnvelope(await deleteRec(target(), host, m1.id, rec.id), "conflict");
      await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      await expectErrorEnvelope(await deleteRec(target(), host, m1.id, rec.id), "conflict");

      // Processing is brief (the hash worker wakes on the webhook), so the MP4 is large and the
      // poll is tight: delete must answer 409 conflict while the recording is hashing.
      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1, bytes: mp4Bytes(16 * 1024 * 1024) });
      let sawProcessing = false;
      const deadline = Date.now() + 10_000;
      for (;;) {
        const seen = (await recPage(target(), host, m1.id)).data.find((row) => row.id === rec.id);
        if (!seen || seen.status === "ready" || seen.status === "failed") break;
        if (seen.status === "processing") {
          await expectErrorEnvelope(await deleteRec(target(), host, m1.id, rec.id), "conflict");
          sawProcessing = true;
          break;
        }
        if (Date.now() >= deadline) break;
        await Bun.sleep(2);
      }
      expect(sawProcessing).toBe(true);
      await waitReady(target(), host, m1.id, rec.id);

      const gone = await deleteRec(target(), host, m1.id, rec.id);
      expect(gone.status, await gone.text()).toBe(204);
      expect((await recPage(target(), host, m1.id)).data.map((row) => row.id)).not.toContain(rec.id);
      await expectErrorEnvelope(await deleteRec(target(), host, m1.id, rec.id), "not_found");
      expect(await auditCount(target(), org.orgId, "meeting.recording_deleted", rec.id)).toBe(1);
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("list: newest first, limit and cursor over several recordings, 400 for bad limit and cursor, all keys present", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Library", participantIds: [],
    });
    try {
      const r1 = await readyRecording(target(), host, m1.id, room1, org.orgId);
      const r2 = await readyRecording(target(), host, m1.id, room1, org.orgId);
      const r3 = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);

      const all = await recPage(target(), host, m1.id);
      expect(Object.keys(all).sort()).toEqual(["data", "nextCursor"]);
      expect(all.data.map((row) => row.id)).toEqual([r3.id, r2.id, r1.id]);
      for (const row of all.data) expectRecordingKeys(row);
      const active = all.data[0];
      expect(active.status).toBe("recording");
      expect(active).toMatchObject({ endedAt: null, endReason: null, durationSeconds: null, sizeBytes: null });
      expect(all.data[1]).toMatchObject({ status: "ready", sizeBytes: 128, durationSeconds: 5, endedAt: expect.any(String), endReason: "host_stopped" });

      const page1 = await recPage(target(), host, m1.id, "limit=2");
      expect(page1.data.map((row) => row.id)).toEqual([r3.id, r2.id]);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = await recPage(target(), host, m1.id, `limit=2&cursor=${encodeURIComponent(page1.nextCursor ?? "")}`);
      expect(page2.data.map((row) => row.id)).toEqual([r1.id]);
      expect(page2.nextCursor).toBeNull();

      for (const query of ["limit=0", "limit=-1", "limit=abc", "cursor=not-valid"]) {
        await expectErrorEnvelope(await listRecs(target(), host, m1.id, query), "invalid_request");
      }
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("download: inline and attachment, 400 disposition, 409 before ready, no-store, real bytes and range, audit, general blob routes refuse", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Watchable", participantIds: [org.admin.userId],
    });
    const bytes = mp4Bytes(256);
    try {
      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      await expectErrorEnvelope(await downloadRec(target(), host, m1.id, rec.id), "conflict");
      await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1, bytes });
      await waitReady(target(), host, m1.id, rec.id);

      const auditsBefore = await auditCount(target(), org.orgId, "blob.download_issued");
      const res = await downloadRec(target(), host, m1.id, rec.id);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await json<{ recording: RecordingRec; download: { method: string; url: string; expiresAt: string } }>(res, 200);
      expect(Object.keys(body).sort()).toEqual(["download", "recording"]);
      expectRecordingKeys(body.recording);
      expect(body.recording).toMatchObject({ id: rec.id, status: "ready", sizeBytes: bytes.length });
      expect(Object.keys(body.download).sort()).toEqual(["expiresAt", "method", "url"]);
      expect(body.download.method).toBe("GET");
      expect(body.download.expiresAt).toMatch(INSTANT_AT);
      expect(new URL(body.download.url).searchParams.get("response-content-disposition") ?? "").toMatch(/^inline/);

      const whole = await target().external(body.download.url);
      expect(whole.status).toBe(200);
      expect(Buffer.from(await whole.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
      const ranged = await target().external(body.download.url, { headers: { range: "bytes=4-11" } });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-range")).toBe(`bytes 4-11/${bytes.length}`);
      expect(Buffer.from(await ranged.arrayBuffer()).equals(Buffer.from(bytes.subarray(4, 12)))).toBe(true);

      const attached = await json<{ download: { url: string } }>(await downloadRec(target(), host, m1.id, rec.id, "disposition=attachment"), 200);
      expect(new URL(attached.download.url).searchParams.get("response-content-disposition") ?? "").toMatch(/^attachment/);
      await expectErrorEnvelope(await downloadRec(target(), host, m1.id, rec.id, "disposition=bogus"), "invalid_request");
      expect(await auditCount(target(), org.orgId, "blob.download_issued")).toBe(auditsBefore + 2);

      const blobId = await recordingBlobId(target(), rec.id);
      expect(blobId).not.toBeNull();
      await expectErrorEnvelope(await api(target(), "GET", `/v1/blobs/${blobId}`, { cookie: host.cookie }), "permission_denied");
      await expectErrorEnvelope(await api(target(), "GET", `/v1/blobs/${blobId}/download`, { cookie: host.cookie }), "permission_denied");
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("activeRecording: null before, six keys while active on list, detail and join (lobby included), null after", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Embedded", participantIds: [org.admin.userId], isLobbyEnabled: true,
    });
    const listed = async (who: Person) => {
      const page = await json<{ data: MeetingDetailR[] }>(await api(target(), "GET", "/v1/meetings?limit=100", { cookie: who.cookie }), 200);
      return page.data.find((row) => row.id === m1.id) ?? null;
    };
    try {
      // The admin waits in the lobby from here on.
      await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m1.id}/join`, { cookie: org.admin.cookie, body: {} }), "meeting_not_admitted");
      expect((await read(target(), host, m1.id) as MeetingDetailR).activeRecording).toBeNull();
      expect((await listed(host))?.activeRecording).toBeNull();
      expect(((await join(target(), host, m1.id)) as JoinR).activeRecording).toBeNull();

      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      const expectActive = (active: MeetingDetailR["activeRecording"]) => {
        expect(active).not.toBeNull();
        expect(Object.keys(active ?? {}).sort()).toEqual(ACTIVE_KEYS);
        expect(active).toMatchObject({ id: rec.id, sessionNumber: 1, status: rec.status, startedBy: host.userId });
        expect(active?.startedAt).toMatch(INSTANT_AT);
      };
      expectActive((await read(target(), host, m1.id) as MeetingDetailR).activeRecording);
      expectActive((await read(target(), org.admin, m1.id) as MeetingDetailR).activeRecording);
      expectActive((await listed(host))?.activeRecording);
      expectActive(((await join(target(), host, m1.id)) as JoinR).activeRecording);

      await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1 });
      await waitReady(target(), host, m1.id, rec.id);
      expect((await read(target(), host, m1.id) as MeetingDetailR).activeRecording).toBeNull();
      expect((await listed(host))?.activeRecording).toBeNull();
      expect(((await join(target(), host, m1.id)) as JoinR).activeRecording).toBeNull();
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("who may watch: host, admitted, invited-absent and invited guest yes; lobby-never-admitted no; kicked empty and 404; non-participants 404; call 409", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const joined = await person(target(), "member", org.orgId);
    const kicked = await person(target(), "member", org.orgId);
    const lobbyPerson = await person(target(), "member", org.orgId);
    const orgAdmin = await person(target(), "admin", org.orgId);
    const outsider = await person(target(), "member");
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Audience",
      participantIds: [org.admin.userId, org.owner.userId, org.guest.userId, joined.userId, kicked.userId],
    });
    let lobby: { meeting: MeetingDetailR; roomName: string } | undefined;
    try {
      await connectLive(target(), joined, m1.id, room1);
      await connectLive(target(), kicked, m1.id, room1);
      const rec = await readyRecording(target(), host, m1.id, room1, org.orgId);

      // Host, the admitted joiner, the invited-but-absent admin and owner, and the invited guest.
      for (const who of [host, joined, org.admin, org.owner, org.guest]) {
        expect((await recPage(target(), who, m1.id)).data.map((row) => row.id)).toContain(rec.id);
        expect((await downloadRec(target(), who, m1.id, rec.id)).status).toBe(200);
      }

      await json(await api(target(), "POST", `/v1/meetings/${m1.id}/participants/${kicked.userId}/kick`, { cookie: host.cookie, body: {} }), 200);
      expect(await recPage(target(), kicked, m1.id)).toEqual({ data: [], nextCursor: null });
      await expectErrorEnvelope(await downloadRec(target(), kicked, m1.id, rec.id), "not_found");

      for (const who of [orgAdmin, outsider]) {
        await expectErrorEnvelope(await listRecs(target(), who, m1.id), "not_found");
        await expectErrorEnvelope(await downloadRec(target(), who, m1.id, rec.id), "not_found");
      }

      const callId = await callMeeting(target(), host, org.admin);
      await expectErrorEnvelope(await listRecs(target(), host, callId), "conflict");
      await expectErrorEnvelope(await listRecs(target(), org.admin, callId), "conflict");
      await expectErrorEnvelope(await downloadRec(target(), host, callId, Bun.randomUUIDv7()), "conflict");
      await expectErrorEnvelope(await listRecs(target(), org.guest, callId), "not_found");
      await expectErrorEnvelope(await deleteRec(target(), host, callId, Bun.randomUUIDv7()), "conflict");
      await expectErrorEnvelope(await deleteRec(target(), org.admin, callId, Bun.randomUUIDv7()), "permission_denied");

      lobby = await liveMeeting(target(), host, {
        kind: "scheduled", title: "Lobby audience", participantIds: [lobbyPerson.userId], isLobbyEnabled: true,
      });
      await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${lobby.meeting.id}/join`, { cookie: lobbyPerson.cookie, body: {} }), "meeting_not_admitted");
      const lobbyRec = await readyRecording(target(), host, lobby.meeting.id, lobby.roomName, org.orgId);
      expect((await recPage(target(), host, lobby.meeting.id)).data.map((row) => row.id)).toContain(lobbyRec.id);
      expect(await recPage(target(), lobbyPerson, lobby.meeting.id)).toEqual({ data: [], nextCursor: null });
      await expectErrorEnvelope(await downloadRec(target(), lobbyPerson, lobby.meeting.id, lobbyRec.id), "not_found");
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
      if (lobby) await cleanupRecording(target(), host, lobby.meeting.id, lobby.roomName, org.orgId);
    }
  });

  test("who may watch across sessions and calendar removal: later invitee sees only the second recording; removed attendee gets 404", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const later = await person(target(), "member", org.orgId);
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Two sessions", participantIds: [],
    });
    let room2 = "";
    try {
      const rec1 = await readyRecording(target(), host, m1.id, room1, org.orgId);
      await json(await api(target(), "POST", `/v1/meetings/${m1.id}/end`, { cookie: host.cookie, body: {} }), 200);
      await json<MeetingDetail>(await api(target(), "POST", `/v1/meetings/${m1.id}/participants`, { cookie: host.cookie, body: { userIds: [later.userId] } }), 200);
      const joined2 = (await join(target(), host, m1.id)) as JoinR;
      room2 = joined2.roomName;
      await send(target(), event("room_started", room2));
      await send(target(), event("participant_joined", room2, { sid: `PA_${crypto.randomUUID()}`, identity: joined2.identity }));
      const rec2 = await readyRecording(target(), host, m1.id, room2, org.orgId);

      const laterIds = (await recPage(target(), later, m1.id)).data.map((row) => row.id);
      expect(laterIds).toContain(rec2.id);
      expect(laterIds).not.toContain(rec1.id);
      await expectErrorEnvelope(await downloadRec(target(), later, m1.id, rec1.id), "not_found");
      expect((await downloadRec(target(), later, m1.id, rec2.id)).status).toBe(200);
      expect((await recPage(target(), host, m1.id)).data.map((row) => row.id)).toEqual(
        expect.arrayContaining([rec1.id, rec2.id]),
      );
    } finally {
      await cleanupRecording(target(), host, m1.id, room2 || room1, org.orgId);
    }

    const { call, createEvent } = calendarApi(target);
    const { addMeeting } = rsvpApi(target);
    const ev = await createEvent(host, {
      title: "Calendar recording", attendeeIds: [org.admin.userId], ...timed("2037-05-10T10:00:00", 60, "UTC"),
    });
    const withConf = await json<CalendarEvent>(await addMeeting(host, ev.id), 200);
    const calMeetingId = (withConf.conference as unknown as AchillesConference).meetingId;
    const joinedCal = (await join(target(), host, calMeetingId)) as JoinR;
    await send(target(), event("room_started", joinedCal.roomName));
    await send(target(), event("participant_joined", joinedCal.roomName, { sid: `PA_${crypto.randomUUID()}`, identity: joinedCal.identity }));
    try {
      const calRec = await readyRecording(target(), host, calMeetingId, joinedCal.roomName, org.orgId);
      expect((await recPage(target(), org.admin, calMeetingId)).data.map((row) => row.id)).toContain(calRec.id);
      await json(await call(host, "PATCH", `/v1/calendar/events/${ev.id}`, { attendeeIds: [] }), 200);
      await expectErrorEnvelope(await listRecs(target(), org.admin, calMeetingId), "not_found");
      await expectErrorEnvelope(await downloadRec(target(), org.admin, calMeetingId, calRec.id), "not_found");
    } finally {
      await cleanupRecording(target(), host, calMeetingId, joinedCal.roomName, org.orgId);
    }
  });

  test("frames: recording_changed reaches host, admitted and lobby, not rejected; recording_ready reaches only session readers", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const toKick = await person(target(), "member", org.orgId);
    const sockets: Socket[] = [];
    const open = async (who: Person) => {
      const socket = await connect(target(), who);
      sockets.push(socket);
      return socket;
    };
    const framesOf = (socket: Socket, type: string, recordingId: string) =>
      socket.frames.filter((frame) => {
        if (frame.type !== "event") return false;
        const ev = frame.event as { type: string; data: { recordingId?: string; recording?: { id?: string } } };
        return ev.type === type && (ev.data.recordingId === recordingId || ev.data.recording?.id === recordingId);
      });
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Frames",
      participantIds: [org.admin.userId, org.owner.userId, org.guest.userId, toKick.userId],
      isLobbyEnabled: true,
    });
    try {
      const hostSock = await open(host);
      const adminSock = await open(org.admin);
      const ownerSock = await open(org.owner);
      const guestSock = await open(org.guest);
      const kickedSock = await open(toKick);

      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${org.admin.userId}/admit`);
      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${toKick.userId}/admit`);
      await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m1.id}/join`, { cookie: org.owner.cookie, body: {} }), "meeting_not_admitted");
      await expectErrorEnvelope(await api(target(), "POST", `/v1/meetings/${m1.id}/join`, { cookie: org.guest.cookie, body: {} }), "meeting_not_admitted");
      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${org.guest.userId}/deny`);

      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      for (const socket of [hostSock, adminSock, ownerSock]) {
        const changed = await nextMeetingEvent<{ recordingId: string; status: string }>(socket, "meeting.recording_changed", m1.id);
        expect(Object.keys(changed).sort()).toEqual(CHANGED_KEYS);
        expect(changed.recordingId).toBe(rec.id);
      }

      // Kick before the recording becomes ready: they got `changed` while admitted, never `ready`.
      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${toKick.userId}/kick`);

      // The rejected guest proves `changed` absence with a later settings frame on the same socket.
      await patchMeeting(target(), host, m1.id, { isChatEnabled: false });
      await nextMeetingEvent(guestSock, "meeting.settings_changed", m1.id);
      expect(framesOf(guestSock, "meeting.recording_changed", rec.id)).toHaveLength(0);

      await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1 });
      await waitReady(target(), host, m1.id, rec.id);

      for (const socket of [hostSock, adminSock]) {
        const ready = await nextMeetingEvent<{ meetingId: string; recording: RecordingRec }>(socket, "meeting.recording_ready", m1.id);
        expect(Object.keys(ready).sort()).toEqual(["meetingId", "recording"]);
        expectRecordingKeys(ready.recording);
        expect(ready.recording).toMatchObject({ id: rec.id, meetingId: m1.id, status: "ready" });
      }

      // Lobby, rejected and kicked-before-ready prove `ready` absence with a later settings frame.
      await patchMeeting(target(), host, m1.id, { isChatEnabled: true });
      for (const socket of [ownerSock, guestSock, kickedSock]) {
        await nextMeetingEvent(socket, "meeting.settings_changed", m1.id);
        expect(framesOf(socket, "meeting.recording_ready", rec.id)).toHaveLength(0);
      }
      expect(framesOf(guestSock, "meeting.recording_changed", rec.id)).toHaveLength(0);
    } finally {
      for (const socket of sockets) socket.close();
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("frames: recording_deleted reaches host and admitted, not lobby, denied or kicked people", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const toKick = await person(target(), "member", org.orgId);
    const sockets: Socket[] = [];
    const open = async (who: Person) => {
      const socket = await connect(target(), who);
      sockets.push(socket);
      return socket;
    };
    const deletedFrames = (socket: Socket, recordingId: string) =>
      socket.frames.filter((frame) => {
        if (frame.type !== "event") return false;
        const ev = frame.event as { type: string; data: { recordingId?: string } };
        return ev.type === "meeting.recording_deleted" && ev.data.recordingId === recordingId;
      });
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Deleted frames",
      participantIds: [org.admin.userId, org.owner.userId, org.guest.userId, toKick.userId],
      isLobbyEnabled: true,
    });
    try {
      const hostSock = await open(host);
      const adminSock = await open(org.admin);
      const ownerSock = await open(org.owner);
      const guestSock = await open(org.guest);
      const kickedSock = await open(toKick);

      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${org.admin.userId}/admit`);
      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${toKick.userId}/admit`);
      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${org.guest.userId}/deny`);
      await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${toKick.userId}/kick`);

      const rec = await readyRecording(target(), host, m1.id, room1, org.orgId);
      const gone = await deleteRec(target(), host, m1.id, rec.id);
      expect(gone.status, await gone.text()).toBe(204);

      for (const socket of [hostSock, adminSock]) {
        const deleted = await nextMeetingEvent<{ meetingId: string; recordingId: string }>(socket, "meeting.recording_deleted", m1.id);
        expect(Object.keys(deleted).sort()).toEqual(["meetingId", "recordingId"]);
        expect(deleted.recordingId).toBe(rec.id);
      }

      // Frames on one socket arrive in order, so a settings frame sent after the delete proves
      // that the lobby, denied and kicked sockets never got the delete frame.
      await patchMeeting(target(), host, m1.id, { isChatEnabled: false });
      for (const socket of [ownerSock, guestSock, kickedSock]) {
        await nextMeetingEvent(socket, "meeting.settings_changed", m1.id);
        expect(deletedFrames(socket, rec.id)).toHaveLength(0);
      }
    } finally {
      for (const socket of sockets) socket.close();
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("cross-meeting paths: download, stop and delete through another meeting are 404 and change nothing", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Mine", participantIds: [],
    });
    const { meeting: m2 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Also mine", participantIds: [],
    });
    try {
      const rec = await readyRecording(target(), host, m1.id, room1, org.orgId);
      await expectErrorEnvelope(await downloadRec(target(), host, m2.id, rec.id), "not_found");
      await expectErrorEnvelope(await stopRec(target(), host, m2.id, rec.id, {}), "not_found");
      await expectErrorEnvelope(await deleteRec(target(), host, m2.id, rec.id), "not_found");
      expect((await recPage(target(), host, m1.id)).data.map((row) => row.id)).toContain(rec.id);
      expect((await downloadRec(target(), host, m1.id, rec.id)).status).toBe(200);

      const rec2 = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      await expectErrorEnvelope(await stopRec(target(), host, m2.id, rec2.id, {}), "not_found");
      expect(["starting", "recording"]).toContain((await recPage(target(), host, m1.id)).data.find((row) => row.id === rec2.id)?.status);
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("delete: answers say whether a recording may be deleted, and one that may not is refused", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Kept until finished", participantIds: [],
    });
    const flags = (isDeletable: boolean) => ({
      isDeletable, isDelayed: false, expectedReadyAt: null, hasMissingPeople: false, hasMissingPictures: false,
    });
    try {
      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      expect(rec).toMatchObject(flags(false));
      await expectErrorEnvelope(await deleteRec(target(), host, m1.id, rec.id), "conflict");
      const stopping = await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      expect(stopping).toMatchObject(flags(false));
      await expectErrorEnvelope(await deleteRec(target(), host, m1.id, rec.id), "conflict");

      await finishRecording(target(), { orgId: org.orgId, recordingId: rec.id, roomName: room1 });
      expect(await waitReady(target(), host, m1.id, rec.id)).toMatchObject(flags(true));
      expect((await deleteRec(target(), host, m1.id, rec.id)).status).toBe(204);
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("delete: a failed recording deletes over HTTP with 204 and is gone from the list", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Doomed recording", participantIds: [],
    });
    try {
      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      await json<RecordingRec>(await stopRec(target(), host, m1.id, rec.id, {}), 200);
      // Honest failure: the finished file is not an MP4, so the hash worker fails the recording.
      await finishRecording(target(), {
        orgId: org.orgId, recordingId: rec.id, roomName: room1,
        bytes: new TextEncoder().encode("x".repeat(128)),
      });
      let failed: RecordingRec | undefined;
      const deadline = Date.now() + 15_000;
      for (;;) {
        failed = (await recPage(target(), host, m1.id)).data.find((row) => row.id === rec.id);
        if (failed?.status === "failed") break;
        if (Date.now() >= deadline) throw new Error(`recording ${rec.id} not failed within 15s; last status ${failed?.status ?? "missing"}`);
        await Bun.sleep(100);
      }
      expect(failed?.endReason).toBe("processing_failed");

      const gone = await deleteRec(target(), host, m1.id, rec.id);
      expect(gone.status, await gone.text()).toBe(204);
      expect((await recPage(target(), host, m1.id)).data.map((row) => row.id)).not.toContain(rec.id);
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("activeRecording: PATCH and host control answers carry it while running and null after end; rejected sees null", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const extra = await person(target(), "member", org.orgId);
    const { meeting: m1, roomName: room1 } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Control answers",
      participantIds: [org.admin.userId, org.guest.userId], isLobbyEnabled: true,
    });
    try {
      const rec = await json<RecordingRec>(await startRec(target(), host, m1.id, {}), 201);
      const expectActive = (body: MeetingDetailR, where: string) => {
        expect("activeRecording" in body, where).toBe(true);
        expect(Object.keys(body.activeRecording ?? {}).sort(), where).toEqual(ACTIVE_KEYS);
        expect(body.activeRecording).toMatchObject({ id: rec.id, startedBy: host.userId });
      };

      expectActive(await patchMeeting(target(), host, m1.id, { isChatEnabled: false }) as MeetingDetailR, "PATCH");
      expectActive(
        await json<MeetingDetailR>(await api(target(), "POST", `/v1/meetings/${m1.id}/participants`, {
          cookie: host.cookie, body: { userIds: [extra.userId] },
        }), 200),
        "add participants",
      );
      expectActive(await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${org.admin.userId}/admit`) as MeetingDetailR, "admit");
      expectActive(await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${org.guest.userId}/deny`) as MeetingDetailR, "deny");
      expectActive(await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${extra.userId}/admit`) as MeetingDetailR, "admit added");
      expectActive(await postHostAction(target(), host, `/v1/meetings/${m1.id}/participants/${extra.userId}/kick`) as MeetingDetailR, "kick");

      // The denied guest is rejected now: detail and list answers carry activeRecording null.
      expect(((await read(target(), org.guest, m1.id)) as MeetingDetailR).activeRecording).toBeNull();
      const guestPage = await json<{ data: MeetingDetailR[] }>(await api(target(), "GET", "/v1/meetings?limit=100", { cookie: org.guest.cookie }), 200);
      expect(guestPage.data.find((row) => row.id === m1.id)?.activeRecording).toBeNull();
      expectActive((await read(target(), host, m1.id)) as MeetingDetailR, "host detail after deny");

      const ended = await json<MeetingDetailR>(await api(target(), "POST", `/v1/meetings/${m1.id}/end`, { cookie: host.cookie, body: {} }), 200);
      expect("activeRecording" in ended).toBe(true);
      expect(ended.activeRecording).toBeNull();
    } finally {
      await cleanupRecording(target(), host, m1.id, room1, org.orgId);
    }
  });

  test("consent: an admitted participant stores answers per connection; repeats, limits, ended recording, 404s", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting, roomName } = await liveMeeting(target(), host, {
      kind: "scheduled", title: "Answered review", participantIds: [org.admin.userId],
    });
    try {
      await connectLive(target(), org.admin, meeting.id, roomName);
      const rec = await json<RecordingRec>(await startRec(target(), host, meeting.id, {}), 201);
      const consent = `${path(meeting.id)}/${rec.id}/consent`;
      const put = (who: Person, body: unknown, at = consent) => api(target(), "PUT", at, { cookie: who.cookie, body });
      const row = (connectionId: string, revision: number, decision = "stay") => ({ connectionId, decision, revision });
      type Stored = { connectionId: string; decision: string; revision: number; decidedAt: string };

      await expectErrorEnvelope(await api(target(), "PUT", consent, { body: row("PA_contract_a", 1) }), "unauthenticated");
      await expectErrorEnvelope(await put(org.owner, row("PA_contract_a", 1)), "not_found");
      await expectErrorEnvelope(await put(org.admin, row("has space", 1)), "invalid_request");
      await expectErrorEnvelope(await put(org.admin, row("PA_contract_a", 0)), "invalid_request");
      await expectErrorEnvelope(await put(org.admin, row("PA_contract_a", 1, "maybe")), "invalid_request");
      await expectErrorEnvelope(await put(org.admin, { ...row("PA_contract_a", 1), extra: 1 }), "invalid_request");
      await expectErrorEnvelope(
        await put(org.admin, row("PA_contract_a", 1), `${path(meeting.id)}/${crypto.randomUUID()}/consent`),
        "not_found",
      );

      const stored = await json<Stored>(await put(org.admin, row("PA_contract_a", 2)), 200);
      expectCamelCaseKeys(stored);
      expect(Object.keys(stored).sort()).toEqual(["connectionId", "decidedAt", "decision", "revision"]);
      expect(stored).toMatchObject(row("PA_contract_a", 2));
      expect(stored.decidedAt).toMatch(INSTANT_AT);
      expect(await json<Stored>(await put(org.admin, row("PA_contract_a", 2)), 200)).toEqual(stored);
      expect(await json<Stored>(await put(org.admin, row("PA_contract_a", 1)), 200)).toEqual(stored);

      // Today's recorder can not apply a withdrawal: refused, and the stored answer stays.
      await expectErrorEnvelope(await put(org.admin, row("PA_contract_a", 3, "withdraw")), "recording_withdrawal_not_supported");
      expect(await json<Stored>(await put(org.admin, row("PA_contract_a", 2)), 200)).toEqual(stored);

      // 20 revisions of one connection, then 409; 50 connections of one person, then 409.
      for (let revision = 3; revision <= 21; revision += 1) {
        expect((await put(org.admin, row("PA_contract_a", revision))).status).toBe(200);
      }
      await expectErrorEnvelope(await put(org.admin, row("PA_contract_a", 22)), "conflict");
      for (let n = 2; n <= 50; n += 1) {
        expect((await put(org.admin, row(`PA_contract_${n}`, 1))).status).toBe(200);
      }
      await expectErrorEnvelope(await put(org.admin, row("PA_contract_51", 1)), "conflict");

      await json<RecordingRec>(await stopRec(target(), host, meeting.id, rec.id, {}), 200);
      await expectErrorEnvelope(await put(host, row("PA_contract_host", 1)), "recording_not_active");
      expect((await put(org.admin, row("PA_contract_2", 1))).status).toBe(200);
    } finally {
      await cleanupRecording(target(), host, meeting.id, roomName, org.orgId);
    }
  });

  test("consent: a start that names the host's connection stores the host's stay; a bad id is 400", async () => {
    const org = await orgWithRoles(target());
    const host = org.member;
    const { meeting, roomName } = await liveMeeting(target(), host, {
      kind: "instant", title: "Started from a connection", participantIds: [],
    });
    try {
      await expectErrorEnvelope(await startRec(target(), host, meeting.id, { connectionId: "has space" }), "invalid_request");
      await expectErrorEnvelope(await startRec(target(), host, meeting.id, { connectionId: 5 }), "invalid_request");
      const rec = await json<RecordingRec>(await startRec(target(), host, meeting.id, { connectionId: "PA_contract_host" }), 201);
      await json<RecordingRec>(await stopRec(target(), host, meeting.id, rec.id, {}), 200);
      const put = (connectionId: string) =>
        api(target(), "PUT", `${path(meeting.id)}/${rec.id}/consent`, {
          cookie: host.cookie, body: { connectionId, decision: "stay", revision: 1 },
        });
      // Stopped, so nothing new can be stored: only the row of the start answers.
      expect(await json<{ revision: number; decision: string }>(await put("PA_contract_host"), 200)).toMatchObject({
        revision: 1, decision: "stay",
      });
      await expectErrorEnvelope(await put("PA_contract_other"), "recording_not_active");
    } finally {
      await cleanupRecording(target(), host, meeting.id, roomName, org.orgId);
    }
  });
});
