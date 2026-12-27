import { useInfiniteQuery, useMutation, type InfiniteData } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  deleteRecording,
  isPreparingRecording,
  listRecordings,
  startRecording,
  stopRecording,
  type MeetingRecordingPageResponse,
} from '../clients/meetingRecordings';
import { meetingKeys, useMeetingQueryClient } from './meetingKeys';

/**
 * No event says that the expected time moved or that preparing takes longer, so the list is asked
 * again every minute while it holds a recording that is being prepared.
 */
export function preparingRefetchInterval(
  data: InfiniteData<MeetingRecordingPageResponse> | undefined
): number | false {
  const preparing = data?.pages.some((page) => page.data.some(isPreparingRecording)) ?? false;
  return preparing ? 60_000 : false;
}

export function useMeetingRecordings(
  meetingId: string | null | undefined,
  options?: { enabled?: boolean; limit?: number }
) {
  const transport = useFeatureTransport('meetings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();

  return useInfiniteQuery(
    {
      queryKey: meetingKeys.recordings(epoch, meetingId ?? ''),
      initialPageParam: undefined as string | undefined,
      queryFn: ({ pageParam, signal }) =>
        listRecordings(transport, meetingId!, { cursor: pageParam, limit: options?.limit }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: Boolean(meetingId) && (options?.enabled ?? true) && canAccess('meetings'),
      refetchInterval: (query) => preparingRefetchInterval(query.state.data),
    },
    queryClient
  );
}

function useInvalidateMeetingRecordings() {
  const queryClient = useMeetingQueryClient();
  const epoch = useSessionEpoch();
  return (meetingId: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: meetingKeys.detail(epoch, meetingId) }),
      queryClient.invalidateQueries({ queryKey: meetingKeys.list(epoch) }),
      queryClient.invalidateQueries({ queryKey: meetingKeys.recordings(epoch, meetingId) }),
    ]);
}

export function useStartRecording() {
  const transport = useFeatureTransport('meetings');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeetingRecordings();

  return useMutation(
    {
      mutationFn: ({ meetingId, connectionId }: { meetingId: string; connectionId?: string }) =>
        startRecording(transport, meetingId, connectionId),
      onSuccess: (_data, vars) => invalidate(vars.meetingId),
    },
    queryClient
  );
}

export function useStopRecording() {
  const transport = useFeatureTransport('meetings');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeetingRecordings();

  return useMutation(
    {
      mutationFn: ({ meetingId, recordingId }: { meetingId: string; recordingId: string }) =>
        stopRecording(transport, meetingId, recordingId),
      onSuccess: (_data, vars) => invalidate(vars.meetingId),
    },
    queryClient
  );
}

export function useDeleteRecording() {
  const transport = useFeatureTransport('meetings');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeetingRecordings();

  return useMutation(
    {
      mutationFn: ({ meetingId, recordingId }: { meetingId: string; recordingId: string }) =>
        deleteRecording(transport, meetingId, recordingId),
      onSuccess: (_data, vars) => invalidate(vars.meetingId),
    },
    queryClient
  );
}
