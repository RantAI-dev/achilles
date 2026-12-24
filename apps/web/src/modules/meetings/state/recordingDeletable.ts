import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import type { MeetingRecordingPageResponse } from '../../../api/clients/meetingRecordings';
import type { MeetingRecordingChangedFrame } from './recordingFrame';
import { isAtLeastAsNew } from './statusFrame';

/**
 * Puts a `meeting.recording_changed` frame's `isDeletable` on the listed row before the refetch
 * answers, so Delete never waits on it. `updatedAt` moves along to keep out an older frame.
 */
export function patchRecordingDeletable(
  queryClient: QueryClient,
  recordingsKey: QueryKey,
  frame: MeetingRecordingChangedFrame
): void {
  const { recordingId, isDeletable, updatedAt } = frame;
  if (isDeletable === undefined) return;
  queryClient.setQueryData<InfiniteData<MeetingRecordingPageResponse>>(recordingsKey, (prev) => {
    if (!prev) return prev;
    return {
      ...prev,
      pages: prev.pages.map((page) => ({
        ...page,
        data: page.data.map((row) =>
          row.id === recordingId && isAtLeastAsNew(updatedAt, row.updatedAt)
            ? { ...row, isDeletable, updatedAt }
            : row
        ),
      })),
    };
  });
}
