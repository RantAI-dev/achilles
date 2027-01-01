// Helpers shared by the meeting recording contract suite. The one place that knows which door a
// target is runs is `finishRecording`: on the server it puts the finished MP4 in the test bucket
// and signs an `egress_ended` webhook; the demo branch is for the web lead to fill in.
import { S3Client, SQL } from "bun";

import { type ContractTarget } from "./harness.ts";
import { create, event, join, type MeetingDetail, send } from "./meetings-fixtures.ts";
import { api, json, type Person } from "./org-fixtures.ts";

export type RecordingStatus = "starting" | "recording" | "stopping" | "processing" | "ready" | "failed";

export interface RecordingRec {
  id: string; meetingId: string; sessionNumber: number; status: RecordingStatus;
  startedBy: string | null; startedAt: string; endedAt: string | null; endReason: string | null;
  durationSeconds: number | null; sizeBytes: number | null; contentType: string;
  createdAt: string; updatedAt: string;
}

export interface ActiveRecording {
  id: string; sessionNumber: number; status: "starting" | "recording" | "stopping";
  startedBy: string | null; startedAt: string; updatedAt: string;
}

export interface RecordingPage { data: RecordingRec[]; nextCursor: string | null }

export interface DownloadBody {
  recording: RecordingRec;
  download: { method: string; url: string; expiresAt: string };
}

export interface MeetingDetailR extends MeetingDetail { activeRecording: ActiveRecording | null }
export interface JoinR {
  token: string; serverUrl: string; roomName: string; identity: string; expiresAt: string;
  activeRecording: ActiveRecording | null;
}

export const RECORDING_KEYS = [
  "contentType", "createdAt", "durationSeconds", "endReason", "endedAt", "id", "meetingId",
  "sessionNumber", "sizeBytes", "startedAt", "startedBy", "status", "updatedAt",
  "expectedReadyAt", "hasMissingPeople", "hasMissingPictures", "isDelayed", "isDeletable",
].sort();
export const ACTIVE_KEYS = ["id", "sessionNumber", "startedAt", "startedBy", "status", "updatedAt", "isConsentEnforced", "isOptIn"].sort();
export const CHANGED_KEYS = [
  "endedAt", "endReason", "meetingId", "recordingId", "sessionNumber", "startedAt", "startedBy", "status", "updatedAt",
  "isDeletable", "isConsentEnforced", "isOptIn",
].sort();

/** A minimal MP4-shaped object: `ftypisom` brands the sniff the hash worker applies. */
export function mp4Bytes(size = 128): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("ftyp"), 4);
  bytes.set(new TextEncoder().encode("isom"), 8);
  bytes.set(new TextEncoder().encode("mp42"), 12);
  return bytes;
}

export function recordingKey(orgId: string, recordingId: string): string {
  return `egress/${orgId}/${recordingId}.mp4`;
}

let s3: S3Client | undefined;
function s3Client(): S3Client {
  s3 ??= new S3Client({
    accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY,
    endpoint: process.env.TEST_S3_ENDPOINT,
    bucket: process.env.TEST_S3_BUCKET,
    region: "us-east-1",
  });
  return s3;
}

let db: SQL | undefined;
function sql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  db ??= new SQL(url);
  return db;
}

export interface FinishArgs {
  orgId: string;
  recordingId: string;
  roomName: string;
  bytes?: Uint8Array;
}

/**
 * Ends the Egress job behind `recordingId` and puts the finished file where the server expects it.
 * Only this helper branches on the door: the rest of the suite must not know which one it runs on.
 */
export async function finishRecording(target: ContractTarget, args: FinishArgs): Promise<void> {
  const bytes = args.bytes ?? mp4Bytes();
  if (target.name === "demo") {
    const { contractRecordings } = await import("../../apps/web/src/demo/transport.ts");
    await contractRecordings.finishRecording({ ...args, bytes });
    return;
  }
  const key = recordingKey(args.orgId, args.recordingId);
  const rows = (await sql().unsafe("SELECT egress_id FROM meeting_recordings WHERE id = $1", [args.recordingId])) as { egress_id: string | null }[];
  const egressId = rows[0]?.egress_id;
  if (!egressId) throw new Error(`recording ${args.recordingId} has no egress_id to finish`);
  await s3Client().write(key, bytes, { contentType: "video/mp4" });
  const body = JSON.stringify({
    id: `EV_${crypto.randomUUID()}`,
    event: "egress_ended",
    egressInfo: {
      egressId,
      roomName: args.roomName,
      status: "EGRESS_COMPLETE",
      roomComposite: { fileOutputs: [{ filepath: key }] },
      fileResults: [{
        filename: key,
        location: `s3://${process.env.TEST_S3_BUCKET}/${key}`,
        size: bytes.length,
        duration: 5_000_000_000,
      }],
    },
  });
  await send(target, body);
}

/** The blob id behind a ready recording, so tests can assert the general blob routes refuse it. */
export async function recordingBlobId(target: ContractTarget, recordingId: string): Promise<string | null> {
  if (target.name === "demo") {
    const { contractRecordings } = await import("../../apps/web/src/demo/transport.ts");
    return contractRecordings.recordingBlobId(recordingId);
  }
  const rows = (await sql().unsafe("SELECT blob_id::text AS blob_id FROM meeting_recordings WHERE id = $1", [recordingId])) as { blob_id: string | null }[];
  return rows[0]?.blob_id ?? null;
}

/** Creates a meeting, joins the host and marks the host connected by webhook, so it is live. */
export async function liveMeeting(
  target: ContractTarget,
  host: Person,
  body: Record<string, unknown>,
): Promise<{ meeting: MeetingDetailR; roomName: string }> {
  const meeting = (await create(target, host, body)) as MeetingDetailR;
  const joined = (await join(target, host, meeting.id)) as JoinR;
  await send(target, event("room_started", joined.roomName));
  await send(target, event("participant_joined", joined.roomName, { sid: `PA_${crypto.randomUUID()}`, identity: joined.identity }));
  return { meeting, roomName: joined.roomName };
}

/** Joins `who` to a live meeting and marks them connected by webhook. */
export async function connectLive(target: ContractTarget, who: Person, meetingId: string, roomName: string): Promise<void> {
  const joined = (await join(target, who, meetingId)) as JoinR;
  await send(target, event("participant_joined", roomName, { sid: `PA_${crypto.randomUUID()}`, identity: joined.identity }));
}

export function startRec(target: ContractTarget, who: Person, meetingId: string, body?: unknown): Promise<Response> {
  return api(target, "POST", `/v1/meetings/${meetingId}/recordings`, {
    cookie: who.cookie,
    ...(body !== undefined ? { body } : {}),
  });
}

export function stopRec(target: ContractTarget, who: Person, meetingId: string, recordingId: string, body?: unknown): Promise<Response> {
  return api(target, "POST", `/v1/meetings/${meetingId}/recordings/${recordingId}/stop`, {
    cookie: who.cookie,
    ...(body !== undefined ? { body } : {}),
  });
}

export function deleteRec(target: ContractTarget, who: Person, meetingId: string, recordingId: string): Promise<Response> {
  return api(target, "DELETE", `/v1/meetings/${meetingId}/recordings/${recordingId}`, { cookie: who.cookie });
}

export function listRecs(target: ContractTarget, who: Person, meetingId: string, query = ""): Promise<Response> {
  return api(target, "GET", `/v1/meetings/${meetingId}/recordings${query ? `?${query}` : ""}`, { cookie: who.cookie });
}

export async function recPage(target: ContractTarget, who: Person, meetingId: string, query = ""): Promise<RecordingPage> {
  return json<RecordingPage>(await listRecs(target, who, meetingId, query), 200);
}

export function downloadRec(target: ContractTarget, who: Person, meetingId: string, recordingId: string, query = ""): Promise<Response> {
  return api(target, "GET", `/v1/meetings/${meetingId}/recordings/${recordingId}/download${query ? `?${query}` : ""}`, { cookie: who.cookie });
}

/** Polls the host's list until `recordingId` is ready; reaching `failed` or the deadline throws. */
export async function waitReady(
  target: ContractTarget,
  host: Person,
  meetingId: string,
  recordingId: string,
  timeoutMs = 15_000,
): Promise<RecordingRec> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const page = await recPage(target, host, meetingId);
    const rec = page.data.find((row) => row.id === recordingId);
    if (rec?.status === "ready") return rec;
    if (rec?.status === "failed") throw new Error(`recording ${recordingId} failed: ${JSON.stringify(rec)}`);
    if (Date.now() >= deadline) throw new Error(`recording ${recordingId} not ready within ${timeoutMs} ms; last status ${rec?.status ?? "missing"}`);
    await Bun.sleep(100);
  }
}

/** Starts a recording, stops it, finishes the Egress job and waits until it is ready. */
export async function readyRecording(
  target: ContractTarget,
  host: Person,
  meetingId: string,
  roomName: string,
  orgId: string,
  bytes?: Uint8Array,
): Promise<RecordingRec> {
  const started = await json<RecordingRec>(await startRec(target, host, meetingId, {}), 201);
  await json<RecordingRec>(await stopRec(target, host, meetingId, started.id, {}), 200);
  await finishRecording(target, { orgId, recordingId: started.id, roomName, bytes });
  return waitReady(target, host, meetingId, started.id);
}

/** Best-effort cleanup: finishes whatever recording is active on the meeting, so a failed test
 * cannot leave the one global recording slot occupied for the next test. */
export async function cleanupRecording(
  target: ContractTarget,
  host: Person,
  meetingId: string,
  roomName: string,
  orgId: string,
): Promise<void> {
  try {
    const page = await recPage(target, host, meetingId);
    const active = page.data.find((row) => ["starting", "recording", "stopping"].includes(row.status));
    if (active) await finishRecording(target, { orgId, recordingId: active.id, roomName });
  } catch {
    // A cleanup failure must not mask the test's own failure; the next test's start will surface it.
  }
}

/** Counts audit rows of `action` (and `objectId`, when given) recorded for `orgId`. */
export async function auditCount(target: ContractTarget, orgId: string, action: string, objectId?: string): Promise<number> {
  const rows = await target.fixtures.auditRows(orgId);
  return rows.filter((row) => row.action === action && (objectId === undefined || row.objectId === objectId)).length;
}
