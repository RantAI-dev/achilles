// The demo door's half of the recording contract harness: the fixtures put the finished MP4
// where the server's egress would have, and this hook drives the recording row through
// `processing` to `ready` (or `failed` for bytes that are not an MP4), as the hash worker would.
import { requireSubtle } from '../lib/subtleCrypto';
import { randomUuid } from '../lib/randomUuid';
import { publishMeetingRecordingChanged, publishMeetingRecordingReady } from './meetingStatusEvents';
import { BLOB_TTL_MS } from './handlers/meetingRecordings';
import type { DemoStore } from './store';

export interface FinishRecordingArgs {
  orgId: string;
  recordingId: string;
  roomName: string;
  bytes?: Uint8Array;
}

export interface RecordingContractHook {
  finishRecording(args: FinishRecordingArgs): Promise<void>;
  recordingBlobId(recordingId: string): string | null;
}

/** A minimal MP4-shaped object, matching the fixtures' `mp4Bytes` default. */
function defaultMp4Bytes(): Uint8Array {
  const bytes = new Uint8Array(128);
  bytes.set(new TextEncoder().encode('ftyp'), 4);
  bytes.set(new TextEncoder().encode('isom'), 8);
  bytes.set(new TextEncoder().encode('mp42'), 12);
  return bytes;
}

/** The hash worker's sniff: an `ftyp` box brand at offset 4. */
function isMp4(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await requireSubtle().digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createRecordingContractHook(store: DemoStore): RecordingContractHook {
  const finishing = new Set<string>();
  async function finishRecording(args: FinishRecordingArgs): Promise<void> {
    if (finishing.has(args.recordingId)) return;
    const recording = store.meetings.findRecordingById(args.recordingId);
    if (!recording || recording.status === 'ready' || recording.status === 'failed') return;
    const meeting = store.meetings.meetings.get(recording.meetingId);
    if (!meeting) return;
    // Synchronous add before any timer or await, so a concurrent duplicate cannot orphan a blob.
    finishing.add(args.recordingId);
    const bytes = args.bytes ?? defaultMp4Bytes();
    const nowIso = store.meetings.nowIso();
    // Synchronous transition, so a poll straight after this call observes `processing`.
    recording.status = 'processing';
    recording.endReason ??= 'host_stopped';
    recording.endedAt ??= nowIso;
    recording.updatedAt = nowIso;
    publishMeetingRecordingChanged(store, meeting, recording);
    store.meetings.emitRecordingChange(recording.meetingId);

    store.meetings.scheduleRecordingTimer(40, () => {
      void (async () => {
        try {
        const current = store.meetings.findRecordingById(args.recordingId);
        const currentMeeting = current ? store.meetings.meetings.get(current.meetingId) : undefined;
        if (!current || !currentMeeting || current.status !== 'processing') return;
        if (!isMp4(bytes)) {
          current.status = 'failed';
          current.endReason = 'processing_failed';
          current.updatedAt = store.meetings.nowIso();
          publishMeetingRecordingChanged(store, currentMeeting, current);
          store.meetings.emitRecordingChange(current.meetingId);
          return;
        }
        const nowMs = Date.now();
        const blobId = randomUuid();
        store.chat.blobs.set(blobId, {
          id: blobId,
          orgId: current.orgId,
          // Server-owned, like the server's register_server_object: no user may use the blob routes.
          ownerUserId: '',
          filename: 'recording.mp4',
          contentType: 'video/mp4',
          sizeBytes: bytes.byteLength,
          sha256: await sha256Hex(bytes),
          status: 'ready',
          createdAt: store.nowIso(),
          uploadedAt: store.nowIso(),
          expiresAt: new Date(nowMs + BLOB_TTL_MS).toISOString(),
          expiresAtMs: nowMs + BLOB_TTL_MS,
          stagedBytes: null,
          finalBytes: new Uint8Array(bytes),
          detectedType: 'video/mp4',
          sourceUrl: null,
        });
        current.blobId = blobId;
        current.status = 'ready';
        current.sizeBytes = bytes.byteLength;
        current.durationSeconds = 5;
        current.updatedAt = store.meetings.nowIso();
        publishMeetingRecordingChanged(store, currentMeeting, current);
        publishMeetingRecordingReady(store, currentMeeting, current);
        store.meetings.emitRecordingChange(current.meetingId);
        } finally {
          finishing.delete(args.recordingId);
        }
      })();
    });
  }

  return {
    finishRecording,
    recordingBlobId: (recordingId: string) =>
      store.meetings.findRecordingById(recordingId)?.blobId ?? null,
  };
}
