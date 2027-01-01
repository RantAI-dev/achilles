import type { InfiniteData } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import {
  getActiveRecording,
  type MeetingRecordingPageResponse,
  type WithActiveRecording,
} from '../../../api/clients/meetingRecordings';
import { meetingKeys, useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { noopWs } from '../../../api/ws';
import { asRecord } from '../../../lib/frameRecord';
import { patchRecordingDeletable } from './recordingDeletable';
import {
  parseMeetingRecordingChangedFrame,
  parseMeetingRecordingDeletedFrame,
  parseMeetingRecordingReadyFrame,
  parseOlderRecordingReadyFrame,
  type MeetingRecordingChangedFrame,
  type MeetingRecordingDeletedFrame,
} from './recordingFrame';
import { noteReconnectHold } from './recordingReconnectHold';
import {
  frameToMonotonicEntry,
  getMonotonicRecording,
  isRecordingUpdateAtLeastAsNew,
  markDetailFetchStarted,
  markDetailFetchSucceeded,
  markDetailSetData,
  recordRecordingChange,
  recordRemoteRecordingDeleted,
  toActiveRecordingResponse,
} from './recordingState';
import { parseMeetingRosterFrame } from './rosterFrame';
import { parseMeetingSettingsFrame, type MeetingSettingsFrame } from './settingsFrame';
import { isAtLeastAsNew, parseMeetingStatusFrame, type MeetingStatusFrame } from './statusFrame';

/** The status fields a `meeting.status_changed` frame patches into a cached meeting. */
function statusPatch(frame: MeetingStatusFrame): Pick<MeetingResponse, 'status' | 'startedAt' | 'endedAt' | 'endReason' | 'updatedAt'> {
  return {
    status: frame.status,
    startedAt: frame.startedAt,
    endedAt: frame.endedAt,
    endReason: frame.endReason,
    updatedAt: frame.updatedAt,
  };
}

/**
 * Refreshes the meeting detail and the list on each `meeting.roster_changed` frame, so an open page
 * and an invitee outside the Meetings module both see the change. On `meeting.status_changed` it first
 * patches the cached status fields (unless the frame is older than the cached row) so every view shows
 * the new status at once, then invalidates so the server's truth replaces the patch. A resync after a
 * reconnect gap invalidates the list and every detail. Mounted beside NotificationSyncBridge.
 */
export function MeetingRosterSync(): null {
  const runtime = useRuntime();
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  const ws = runtime.ws ?? noopWs;
  const allowed = canAccess('meetings');

  useEffect(() => {
    if (!allowed) return;
    let patchingRecordingDetail = false;
    // The recording that each cached meeting names, to tell a write that changes it from one that leaves it as it was.
    const namedIn = new Map<string, string | null>();

    const offCache = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (
        !Array.isArray(key) ||
        key.length !== 4 ||
        key[0] !== 'meetings' ||
        key[1] !== epoch ||
        key[2] !== 'detail' ||
        typeof key[3] !== 'string' ||
        !key[3]
      ) {
        return;
      }
      const meetingId = key[3];
      const names = (): boolean => {
        const named = getActiveRecording(event.query.state.data as WithActiveRecording<MeetingDetail> | undefined)?.id ?? null;
        const isSame = namedIn.has(meetingId) && namedIn.get(meetingId) === named;
        namedIn.set(meetingId, named);
        return !isSame;
      };
      if (event.type === 'added') {
        if (event.query.state.status === 'success' && !patchingRecordingDetail) {
          markDetailSetData(epoch, meetingId);
        }
        return;
      }
      if (event.type !== 'updated') return;
      if (event.action.type === 'fetch') {
        markDetailFetchStarted(epoch, meetingId);
      } else if (event.action.type === 'success') {
        const namesAnother = names();
        if (event.action.manual) {
          // A write by the page that leaves the recording as it was says nothing about it: the time of the server's
          // last answer stays. One that changes it has no time at which the server was asked.
          if (namesAnother && !patchingRecordingDetail) markDetailSetData(epoch, meetingId);
        } else {
          const fetched = event.query.state.data as WithActiveRecording<MeetingDetail> | undefined;
          noteReconnectHold(epoch, meetingId, fetched);
          markDetailFetchSucceeded(epoch, meetingId, undefined, getActiveRecording(fetched));
        }
      }
    });

    const applyStatusFrame = (frame: MeetingStatusFrame): void => {
      const listKey = meetingKeys.list(epoch);
      const detailKey = meetingKeys.detail(epoch, frame.meetingId);
      let inList = false;
      queryClient.setQueryData<MeetingResponse[]>(listKey, (prev) => {
        if (!prev) return prev;
        const index = prev.findIndex((m) => m.id === frame.meetingId);
        if (index < 0) return prev;
        inList = true;
        if (!isAtLeastAsNew(frame.updatedAt, prev[index].updatedAt)) return prev;
        const next = [...prev];
        next[index] = { ...next[index], ...statusPatch(frame) };
        return next;
      });
      let detailCached = false;
      queryClient.setQueryData<MeetingDetail>(detailKey, (prev) => {
        if (!prev) return prev;
        detailCached = true;
        if (!isAtLeastAsNew(frame.updatedAt, prev.updatedAt)) return prev;
        return { ...prev, ...statusPatch(frame) };
      });
      void queryClient.invalidateQueries({ queryKey: listKey });
      // A frame for a meeting missing from the cached list is a create: only the list needs the refetch.
      if (inList || detailCached) {
        void queryClient.invalidateQueries({ queryKey: detailKey });
      }
    };

    const applySettingsFrame = (frame: MeetingSettingsFrame): void => {
      const listKey = meetingKeys.list(epoch);
      const detailKey = meetingKeys.detail(epoch, frame.meetingId);
      let inList = false;
      queryClient.setQueryData<MeetingResponse[]>(listKey, (prev) => {
        if (!prev) return prev;
        const index = prev.findIndex((m) => m.id === frame.meetingId);
        if (index < 0) return prev;
        inList = true;
        if (prev[index].isChatEnabled === frame.isChatEnabled) return prev;
        const next = [...prev];
        next[index] = { ...next[index], isChatEnabled: frame.isChatEnabled };
        return next;
      });
      let detailCached = false;
      queryClient.setQueryData<MeetingDetail>(detailKey, (prev) => {
        if (!prev) return prev;
        detailCached = true;
        if (prev.isChatEnabled === frame.isChatEnabled) return prev;
        return { ...prev, isChatEnabled: frame.isChatEnabled };
      });
      void queryClient.invalidateQueries({ queryKey: listKey });
      if (inList || detailCached) {
        void queryClient.invalidateQueries({ queryKey: detailKey });
      }
    };

    const applyRecordingChangedFrame = (frame: MeetingRecordingChangedFrame): void => {
      const accepted = recordRecordingChange(epoch, frame);
      const listKey = meetingKeys.list(epoch);
      const detailKey = meetingKeys.detail(epoch, frame.meetingId);
      const recordingsKey = meetingKeys.recordings(epoch, frame.meetingId);

      if (accepted) {
        // With the value that was kept, as an event can leave it out.
        const entry = getMonotonicRecording(epoch, frame.meetingId) ?? frameToMonotonicEntry(frame);
        const nextActive = toActiveRecordingResponse(entry);
        queryClient.setQueryData<WithActiveRecording<MeetingResponse>[]>(listKey, (prev) => {
          if (!prev) return prev;
          const index = prev.findIndex((m) => m.id === frame.meetingId);
          if (index < 0) return prev;
          const existing = getActiveRecording(prev[index]);
          if (existing && !isRecordingUpdateAtLeastAsNew(entry, existing)) return prev;
          const next = [...prev];
          next[index] = { ...next[index], activeRecording: nextActive };
          return next;
        });
        patchingRecordingDetail = true;
        try {
          queryClient.setQueryData<WithActiveRecording<MeetingDetail>>(detailKey, (prev) => {
            if (!prev) return prev;
            const existing = getActiveRecording(prev);
            if (existing && !isRecordingUpdateAtLeastAsNew(entry, existing)) return prev;
            return { ...prev, activeRecording: nextActive };
          });
        } finally {
          patchingRecordingDetail = false;
        }
      }

      // Outside `accepted`: that orders the meeting's active recording, not each listed row.
      patchRecordingDeletable(queryClient, recordingsKey, frame);
      void queryClient.invalidateQueries({ queryKey: recordingsKey });
      void queryClient.invalidateQueries({ queryKey: detailKey });
    };

    // Drops the row from every open panel at once; the invalidation then reconciles the pages.
    // The confirmed delete is recorded first so an open player closes on the frame itself, even
    // if the reconciling refetch then fails.
    const applyRecordingDeletedFrame = (frame: MeetingRecordingDeletedFrame): void => {
      recordRemoteRecordingDeleted(frame.meetingId, frame.recordingId);
      const recordingsKey = meetingKeys.recordings(epoch, frame.meetingId);
      queryClient.setQueryData<InfiniteData<MeetingRecordingPageResponse>>(recordingsKey, (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          pages: prev.pages.map((page) => ({
            ...page,
            data: page.data.filter((recording) => recording.id !== frame.recordingId),
          })),
        };
      });
      void queryClient.invalidateQueries({ queryKey: recordingsKey });
    };

    const offFrame = ws.onFrame((frame) => {
      if (asRecord(frame)?.type === 'ready') {
        void queryClient.invalidateQueries({
          queryKey: meetingKeys.all(epoch),
          predicate: (q) => q.state.fetchStatus !== 'fetching',
        });
        return;
      }
      const status = parseMeetingStatusFrame(frame);
      if (status) {
        applyStatusFrame(status);
        return;
      }
      const settings = parseMeetingSettingsFrame(frame);
      if (settings) {
        applySettingsFrame(settings);
        return;
      }
      const recordingChanged = parseMeetingRecordingChangedFrame(frame);
      if (recordingChanged) {
        applyRecordingChangedFrame(recordingChanged);
        return;
      }
      const recordingReady = parseMeetingRecordingReadyFrame(frame) ?? parseOlderRecordingReadyFrame(frame);
      if (recordingReady) {
        void queryClient.invalidateQueries({
          queryKey: meetingKeys.recordings(epoch, recordingReady.meetingId),
        });
        return;
      }
      const recordingDeleted = parseMeetingRecordingDeletedFrame(frame);
      if (recordingDeleted) {
        applyRecordingDeletedFrame(recordingDeleted);
        return;
      }
      const roster = parseMeetingRosterFrame(frame);
      if (!roster) return;
      void queryClient.invalidateQueries({ queryKey: meetingKeys.detail(epoch, roster.meetingId) });
      void queryClient.invalidateQueries({ queryKey: meetingKeys.list(epoch) });
    });
    const offResync = ws.onResync(() => {
      void queryClient.invalidateQueries({ queryKey: meetingKeys.all(epoch) });
    });
    return () => {
      offCache();
      offFrame();
      offResync();
    };
  }, [allowed, ws, queryClient, epoch]);

  return null;
}
