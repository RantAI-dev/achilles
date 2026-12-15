import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  deleteRecording,
  getRecordingDownload,
  isDemoDownloadUrl,
  listRecordings,
  resolveRecordingPlaybackSrc,
  startRecording,
  stopRecording,
} from '../../../api/clients/meetingRecordings';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { resetAllStores } from '../../../store/resetRegistry';
import {
  parseMeetingRecordingChangedFrame,
  parseMeetingRecordingReadyFrame,
} from '../state/recordingFrame';
import {
  isRoomRecordingConsented,
} from '../state/recordingConsentFlow';
import {
  beginHostRecordingStart,
  cancelHostRecordingStart,
  completeHostRecordingStart,
  formatUnexpectedRecordingEnd,
  getEffectiveActiveRecording,
  getMonotonicRecording,
  hasRecordingConsent,
  isHostRecordingStartPending,
  isRecordingUpdateAtLeastAsNew,
  markRecordingConsented,
  nextRecordingClockSeq,
  reconcileActiveRecording,
  recordRecordingChange,
  resetRecordingConsent,
} from '../state/recordingState';

describe('meetingRecordings client', () => {
  it('dispatches all 5 recording endpoints with expected paths, methods, and queries', async () => {
    const calls: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        calls.push(req);
        return {} as T;
      },
    };

    await startRecording(transport, 'm-1');
    await stopRecording(transport, 'm-1', 'rec-1');
    await listRecordings(transport, 'm-1', { limit: 20, cursor: 'cur-2' });
    await getRecordingDownload(transport, 'm-1', 'rec-1', 'attachment');
    await deleteRecording(transport, 'm-1', 'rec-1');

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/meetings/m-1/recordings',
      'POST /v1/meetings/m-1/recordings/rec-1/stop',
      'GET /v1/meetings/m-1/recordings?limit=20&cursor=cur-2',
      'GET /v1/meetings/m-1/recordings/rec-1/download?disposition=attachment',
      'DELETE /v1/meetings/m-1/recordings/rec-1',
    ]);
    expect(calls[0].body).toEqual({});
    expect(calls[1].body).toEqual({});
  });

  it('passes real presigned S3 URLs straight through without calling externalFetch, and resolves demo blob URLs via object URL', async () => {
    expect(isDemoDownloadUrl('https://blobs.demo.invalid/rec-1.mp4')).toBe(true);
    expect(isDemoDownloadUrl('https://s3.example.com/egress/1.mp4')).toBe(false);

    let fetchCalls = 0;
    const realFetch: FetchLike = async () => {
      fetchCalls += 1;
      return new Response(new Uint8Array([0, 1, 2]), { status: 200 });
    };

    const realResolved = await resolveRecordingPlaybackSrc(
      realFetch,
      'https://s3.example.com/egress/1.mp4?sig=abc'
    );
    expect(realResolved.src).toBe('https://s3.example.com/egress/1.mp4?sig=abc');
    expect(fetchCalls).toBe(0);
    realResolved.revoke();

    const demoResolved = await resolveRecordingPlaybackSrc(
      realFetch,
      'https://blobs.demo.invalid/rec-1.mp4'
    );
    expect(fetchCalls).toBe(1);
    expect(demoResolved.src.startsWith('blob:')).toBe(true);
    demoResolved.revoke();
  });
});

describe('recordingFrame parsers', () => {
  it('parses valid meeting.recording_changed and meeting.recording_ready frames and rejects invalid ones', () => {
    const changed = parseMeetingRecordingChangedFrame({
      type: 'event',
      event: {
        id: 'ev-1',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:00:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: 'm-1',
          recordingId: 'rec-1',
          sessionNumber: 1,
          status: 'recording',
          startedBy: 'u-1',
          startedAt: '2026-12-14T10:00:00.000Z',
          endedAt: null,
          endReason: null,
          updatedAt: '2026-12-14T10:00:01.000Z',
        },
      },
    });
    expect(changed).toEqual({
      meetingId: 'm-1',
      recordingId: 'rec-1',
      sessionNumber: 1,
      status: 'recording',
      startedBy: 'u-1',
      startedAt: '2026-12-14T10:00:00.000Z',
      endedAt: null,
      endReason: null,
      updatedAt: '2026-12-14T10:00:01.000Z',
    });

    expect(
      parseMeetingRecordingChangedFrame({
        type: 'event',
        event: { type: 'meeting.recording_changed', data: { meetingId: 'm-1', status: 'bogus' } },
      })
    ).toBeNull();

    const ready = parseMeetingRecordingReadyFrame({
      type: 'event',
      event: {
        id: 'ev-2',
        type: 'meeting.recording_ready',
        occurredAt: '2026-12-14T10:05:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: 'm-1',
          recording: {
            id: 'rec-1',
            meetingId: 'm-1',
            sessionNumber: 1,
            status: 'ready',
            startedBy: 'u-1',
            startedAt: '2026-12-14T10:00:00.000Z',
            endedAt: '2026-12-14T10:04:00.000Z',
            endReason: 'host_stopped',
            durationSeconds: 240,
            sizeBytes: 123456,
            contentType: 'video/mp4',
            createdAt: '2026-12-14T10:00:00.000Z',
            updatedAt: '2026-12-14T10:05:00.000Z',
          },
        },
      },
    });
    expect(ready?.meetingId).toBe('m-1');
    expect(ready?.recording.durationSeconds).toBe(240);
    expect(parseMeetingRecordingReadyFrame({ type: 'ready' })).toBeNull();
  });
});

describe('recordingState monotonicity, consent, and reconciliation', () => {
  beforeEach(() => {
    resetRecordingConsent();
  });

  afterEach(() => {
    resetRecordingConsent();
  });

  it('orders updates monotonically and never lets an older or terminal event hide a newer active recording', () => {
    const t1 = '2026-12-14T10:00:00.000Z';
    const t2 = '2026-12-14T10:00:05.000Z';

    // Same timestamp + same id: higher status rank wins, downgrade rejected.
    expect(
      isRecordingUpdateAtLeastAsNew(
        { id: 'rec-1', status: 'recording', updatedAt: t1 },
        { id: 'rec-1', status: 'starting', updatedAt: t1 }
      )
    ).toBe(true);
    expect(
      isRecordingUpdateAtLeastAsNew(
        { id: 'rec-1', status: 'starting', updatedAt: t1 },
        { id: 'rec-1', status: 'recording', updatedAt: t1 }
      )
    ).toBe(false);

    // Terminal event for older recording at same/older time cannot hide active recording.
    expect(
      isRecordingUpdateAtLeastAsNew(
        { id: 'rec-old', status: 'ready', updatedAt: t2 },
        { id: 'rec-new', status: 'recording', updatedAt: t2 }
      )
    ).toBe(false);

    expect(
      recordRecordingChange(0, {
        meetingId: 'm-1',
        recordingId: 'rec-2',
        sessionNumber: 1,
        status: 'recording',
        startedBy: 'u-1',
        startedAt: t2,
        endedAt: null,
        endReason: null,
        updatedAt: t2,
      })
    ).toBe(true);

    // Older WS event is rejected.
    expect(
      recordRecordingChange(0, {
        meetingId: 'm-1',
        recordingId: 'rec-1',
        sessionNumber: 1,
        status: 'ready',
        startedBy: 'u-1',
        startedAt: t1,
        endedAt: t1,
        endReason: 'host_stopped',
        updatedAt: t1,
      })
    ).toBe(false);
    expect(getMonotonicRecording(0, 'm-1')?.id).toBe('rec-2');
  });

  it('reconciles detail, WS, and LiveKit isRecording with starting beating isRecording:false', () => {
    // LiveKit flag arrives first.
    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailUpdatedAt: '2026-12-14T10:00:00.000Z',
        wsEntry: null,
        livekitRecording: true,
        livekitStartedAt: '2026-12-14T10:00:02.000Z',
      })
    ).toEqual({
      isActive: true,
      recordingId: null,
      status: 'recording',
      startedAt: '2026-12-14T10:00:02.000Z',
      activeRecording: null,
    });

    // starting wins over LiveKit isRecording: false.
    expect(
      reconcileActiveRecording({
        detailActive: {
          id: 'rec-1',
          sessionNumber: 1,
          status: 'starting',
          startedBy: 'u-1',
          startedAt: '2026-12-14T10:00:00.000Z',
          updatedAt: '2026-12-14T10:00:00.000Z',
        },
        wsEntry: null,
        livekitRecording: false,
      })
    ).toMatchObject({
      isActive: true,
      recordingId: 'rec-1',
      status: 'starting',
    });

    // Newer WS terminal event overrides stale detailActive.
    expect(
      reconcileActiveRecording({
        detailActive: {
          id: 'rec-1',
          sessionNumber: 1,
          status: 'recording',
          startedBy: 'u-1',
          startedAt: '2026-12-14T10:00:00.000Z',
          updatedAt: '2026-12-14T10:00:01.000Z',
        },
        wsEntry: {
          id: 'rec-1',
          sessionNumber: 1,
          status: 'processing',
          startedBy: 'u-1',
          startedAt: '2026-12-14T10:00:00.000Z',
          endedAt: '2026-12-14T10:01:00.000Z',
          endReason: 'host_stopped',
          updatedAt: '2026-12-14T10:01:00.000Z',
        },
        livekitRecording: false,
      })
    ).toEqual({
      isActive: false,
      recordingId: null,
      status: null,
      startedAt: null,
      activeRecording: null,
    });
  });

  it('tracks initiating-tab holds and resets consent memory via resetAllStores', () => {
    beginHostRecordingStart('m-1');
    expect(isHostRecordingStartPending('m-1')).toBe(true);
    completeHostRecordingStart('m-1', 'rec-own');
    expect(isHostRecordingStartPending('m-1')).toBe(false);
    expect(hasRecordingConsent('rec-own')).toBe(true);
    expect(hasRecordingConsent('rec-other')).toBe(false);

    beginHostRecordingStart('m-2');
    cancelHostRecordingStart('m-2');
    expect(isHostRecordingStartPending('m-2')).toBe(false);

    markRecordingConsented('rec-extra');
    expect(hasRecordingConsent('rec-extra')).toBe(true);
    resetAllStores();
    expect(hasRecordingConsent('rec-own')).toBe(false);
    expect(hasRecordingConsent('rec-extra')).toBe(false);
  });

  it('formats unexpected recording end reasons in plain words and ignores expected stops', () => {
    expect(formatUnexpectedRecordingEnd('failed', 'egress_lost')).toContain('recorder left');
    expect(formatUnexpectedRecordingEnd('processing', 'max_duration')).toContain('maximum recording duration');
    expect(formatUnexpectedRecordingEnd('processing', 'max_size')).toContain('maximum file size');
    expect(formatUnexpectedRecordingEnd('failed', 'egress_interrupted')).toContain('interrupted');
    expect(formatUnexpectedRecordingEnd('failed', 'start_timeout')).toContain('in time');
    expect(formatUnexpectedRecordingEnd('failed', 'processing_failed')).toContain('processing');
    expect(formatUnexpectedRecordingEnd('processing', 'host_stopped')).toBeNull();
    expect(formatUnexpectedRecordingEnd('processing', 'meeting_ended')).toBeNull();
    expect(formatUnexpectedRecordingEnd('recording', 'max_duration')).toBeNull();
    expect(formatUnexpectedRecordingEnd('failed', null)).toBeNull();
  });

  it('never lets a late terminal event for r1 overwrite newer active r2 regardless of updatedAt, and clears missed terminal WS via fresh detail fetch', () => {
    const t1 = '2026-12-14T10:00:00.000Z';
    const t2 = '2026-12-14T10:01:00.000Z';
    const t3 = '2026-12-14T10:05:00.000Z';

    // r1 finishes processing (updatedAt = t3 > t2) while r2 is already active (startedAt = t2).
    expect(
      isRecordingUpdateAtLeastAsNew(
        { id: 'rec-1', status: 'ready', updatedAt: t3 },
        { id: 'rec-2', status: 'recording', updatedAt: t2 }
      )
    ).toBe(false);

    // Between two different active recordings, newer startedAt wins.
    expect(
      isRecordingUpdateAtLeastAsNew(
        { id: 'rec-2', status: 'starting', startedAt: t2, updatedAt: t2 } as never,
        { id: 'rec-1', status: 'recording', startedAt: t1, updatedAt: t3 } as never
      )
    ).toBe(true);

    // recordRecordingChange keeps r2 active when r1 fails processing later.
    expect(
      recordRecordingChange(0, {
        meetingId: 'm-late',
        recordingId: 'rec-2',
        sessionNumber: 2,
        status: 'recording',
        startedBy: 'u-1',
        startedAt: t2,
        endedAt: null,
        endReason: null,
        updatedAt: t2,
      })
    ).toBe(true);
    expect(
      recordRecordingChange(0, {
        meetingId: 'm-late',
        recordingId: 'rec-1',
        sessionNumber: 1,
        status: 'failed',
        startedBy: 'u-1',
        startedAt: t1,
        endedAt: t3,
        endReason: 'processing_failed',
        updatedAt: t3,
      })
    ).toBe(false);
    expect(getMonotonicRecording(0, 'm-late')?.id).toBe('rec-2');

    // Fresh detail fetch with activeRecording: null clears stale WS even when meeting.updatedAt <= wsEntry.updatedAt,
    // while stale in-flight detail fetch started before wsEntry does not.
    const wsActive = {
      id: 'rec-stale',
      sessionNumber: 1,
      status: 'recording' as const,
      startedBy: 'u-1',
      startedAt: t2,
      endedAt: null,
      endReason: null,
      updatedAt: t2,
      receivedAtMs: 1000,
    };
    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailUpdatedAt: t1,
        detailFetchedAtMs: 900,
        wsEntry: wsActive,
      } as never).isActive
    ).toBe(true);
    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailUpdatedAt: t1,
        detailFetchedAtMs: 1500,
        wsEntry: wsActive,
      } as never).isActive
    ).toBe(false);
  });

  it('ignores stale host recording start generations after reset and treats pending host start as consented', () => {
    const gen1 = beginHostRecordingStart('m-gen');
    expect(isRoomRecordingConsented({ meeting: null, meetingId: 'm-gen', epoch: 0, roomIsRecording: true })).toBe(true);

    resetRecordingConsent();
    const gen2 = beginHostRecordingStart('m-gen');
    expect(gen2).not.toBe(gen1);

    // Stale completion from before persona switch/reset must neither grant consent nor decrement gen2's hold.
    completeHostRecordingStart('m-gen', 'rec-stale-host', gen1);
    expect(hasRecordingConsent('rec-stale-host')).toBe(false);
    expect(isHostRecordingStartPending('m-gen')).toBe(true);

    completeHostRecordingStart('m-gen', 'rec-new-host', gen2);
    expect(hasRecordingConsent('rec-new-host')).toBe(true);
    expect(isHostRecordingStartPending('m-gen')).toBe(false);
  });

  it('honors livekitToken (matching runId & terminalSeq) and boundByRun in isRoomRecordingConsented', () => {
    const meeting = { id: 'm-lk', kind: 'instant', activeRecording: null };
    const tracker = { runId: 1, prevRecording: true, prevReconnectEpoch: 0, boundByRun: new Map<number, string>() };
    const token = { meetingId: 'm-lk', epoch: 0, livekitRunId: 1, bound: false, createdAtTerminalSeq: 0 };

    expect(
      isRoomRecordingConsented({
        meeting,
        meetingId: 'm-lk',
        epoch: 0,
        roomIsRecording: true,
        livekitToken: token,
        tracker,
      })
    ).toBe(true);

    // Terminal event invalidates the livekitToken unless boundByRun records the run.
    recordRecordingChange(0, {
      meetingId: 'm-lk',
      recordingId: 'r1',
      sessionNumber: 1,
      status: 'processing',
      startedBy: 'u-1',
      startedAt: '2026-12-14T10:00:00.000Z',
      endedAt: '2026-12-14T10:01:00.000Z',
      endReason: 'host_stopped',
      updatedAt: '2026-12-14T10:01:00.000Z',
    });
    expect(
      isRoomRecordingConsented({
        meeting,
        meetingId: 'm-lk',
        epoch: 0,
        roomIsRecording: true,
        livekitToken: token,
        tracker,
      })
    ).toBe(false);

    tracker.boundByRun.set(1, '__terminal__');
    expect(
      isRoomRecordingConsented({
        meeting,
        meetingId: 'm-lk',
        epoch: 0,
        roomIsRecording: true,
        livekitToken: null,
        tracker,
      })
    ).toBe(true);
  });
});

describe('recordingState LiveKit fallback vs newer server answers', () => {
  const T1 = '2026-12-14T10:00:00.000Z';
  const T2 = '2026-12-14T10:01:00.000Z';
  const inactive = {
    isActive: false,
    recordingId: null,
    status: null,
    startedAt: null,
    activeRecording: null,
  };

  beforeEach(() => {
    resetRecordingConsent();
  });

  afterEach(() => {
    resetRecordingConsent();
  });

  function terminalEntry(receivedSeq: number, receivedAtMs: number) {
    return {
      id: 'rec-1',
      sessionNumber: 1,
      status: 'ready' as const,
      startedBy: 'u-1',
      startedAt: T1,
      endedAt: T2,
      endReason: 'host_stopped' as const,
      updatedAt: T2,
      receivedSeq,
      receivedAtMs,
    };
  }

  it('hides the LiveKit fallback when a terminal WS entry arrived after the flag rose', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: terminalEntry(10, 2000),
        livekitRecording: true,
        livekitRoseSeq: 5,
        livekitRoseAtMs: 1000,
      })
    ).toEqual(inactive);

    // The ms clock alone decides when no seq is stamped.
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: terminalEntry(10, 2000),
        livekitRecording: true,
        livekitRoseSeq: null,
        livekitRoseAtMs: 1000,
      }).isActive
    ).toBe(false);
  });

  it('hides the fallback when a detail fetch that started after the rise shows no active recording', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailFetchedSeq: 10,
        detailFetchedAtMs: 2000,
        wsEntry: null,
        livekitRecording: true,
        livekitRoseSeq: 5,
        livekitRoseAtMs: 1000,
      })
    ).toEqual(inactive);

    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailFetchedSeq: null,
        detailFetchedAtMs: 2000,
        wsEntry: null,
        livekitRecording: true,
        livekitRoseSeq: null,
        livekitRoseAtMs: 1000,
      }).isActive
    ).toBe(false);
  });

  it('keeps the fallback when the terminal WS entry arrived before the flag rose', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: terminalEntry(3, 500),
        livekitRecording: true,
        livekitRoseSeq: 5,
        livekitRoseAtMs: 1000,
      })
    ).toMatchObject({ isActive: true, recordingId: null, status: 'recording' });

    // Received in the same tick as the rise is not after it.
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: terminalEntry(5, 1000),
        livekitRecording: true,
        livekitRoseSeq: 5,
        livekitRoseAtMs: 1000,
      }).isActive
    ).toBe(true);
  });

  it('keeps the fallback when the detail fetch started before the flag rose (late joiner)', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailFetchedSeq: 3,
        detailFetchedAtMs: 500,
        wsEntry: null,
        livekitRecording: true,
        livekitRoseSeq: 5,
        livekitRoseAtMs: 1000,
      }).isActive
    ).toBe(true);
  });

  it('shows the mark again when the flag rises again after the terminal entry', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: terminalEntry(10, 2000),
        livekitRecording: true,
        livekitRoseSeq: 20,
        livekitRoseAtMs: 3000,
      })
    ).toMatchObject({ isActive: true, recordingId: null, status: 'recording' });
  });

  it('still honours an active WS entry received after the rise', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: {
          id: 'rec-9',
          sessionNumber: 2,
          status: 'recording' as const,
          startedBy: 'u-1',
          startedAt: T2,
          endedAt: null,
          endReason: null,
          updatedAt: T2,
          receivedSeq: 10,
          receivedAtMs: 2000,
        },
        livekitRecording: true,
        livekitRoseSeq: 5,
        livekitRoseAtMs: 1000,
      })
    ).toMatchObject({ isActive: true, recordingId: 'rec-9', status: 'recording' });
  });

  it('without a rose stamp (consent callers) the LiveKit fallback behaves as today', () => {
    expect(
      reconcileActiveRecording({
        detailActive: null,
        wsEntry: terminalEntry(10, 2000),
        livekitRecording: true,
      })
    ).toMatchObject({ isActive: true, recordingId: null, status: 'recording' });

    expect(
      reconcileActiveRecording({
        detailActive: null,
        detailFetchedSeq: 10,
        detailFetchedAtMs: 2000,
        wsEntry: null,
        livekitRecording: true,
      }).isActive
    ).toBe(true);
  });

  it('getEffectiveActiveRecording hides the fallback for a rose before the terminal entry, and not without one', () => {
    expect(
      recordRecordingChange(0, {
        meetingId: 'm-rose',
        recordingId: 'rec-1',
        sessionNumber: 1,
        status: 'processing',
        startedBy: 'u-1',
        startedAt: T1,
        endedAt: T2,
        endReason: 'host_stopped',
        updatedAt: T2,
      })
    ).toBe(true);
    const entry = getMonotonicRecording(0, 'm-rose');
    expect(entry?.receivedSeq).toBeDefined();

    const meeting = { id: 'm-rose', kind: 'instant', updatedAt: T2, activeRecording: null };
    expect(getEffectiveActiveRecording(meeting, 0, true, null, null).isActive).toBe(true);
    expect(
      getEffectiveActiveRecording(meeting, 0, true, null, null, {
        atMs: (entry?.receivedAtMs ?? 0) - 1,
        seq: (entry?.receivedSeq ?? 0) - 1,
      }).isActive
    ).toBe(false);
    expect(
      getEffectiveActiveRecording(meeting, 0, true, null, null, {
        atMs: Date.now(),
        seq: nextRecordingClockSeq(),
      }).isActive
    ).toBe(true);
  });
});
