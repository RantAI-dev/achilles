import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  addParticipants,
  admitParticipant,
  createMeeting,
  denyParticipant,
  endMeeting,
  getMeeting,
  kickParticipant,
  listMeetings,
  muteAll,
  muteParticipant,
  patchMeeting,
  type CreateMeetingRequest,
  type MeetingDetail,
  type MeetingResponse,
  type PatchMeetingRequest,
} from '../clients/meetings';
import { useDocumentVisible } from '../../lib/useDocumentVisible';
import { meetingKeys, useMeetingQueryClient } from './meetingKeys';

export function useMeetingsList(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('meetings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();

  return useQuery<MeetingResponse[]>(
    {
      queryKey: meetingKeys.list(epoch),
      queryFn: ({ signal }) => listMeetings(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('meetings'),
    },
    queryClient
  );
}

export function useMeetingDetail(
  id: string | null | undefined,
  options?: { pollMs?: number | false; enabled?: boolean }
) {
  const transport = useFeatureTransport('meetings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  const visible = useDocumentVisible();

  const pollMs = options?.pollMs;
  const refetchInterval = visible && pollMs && pollMs > 0 ? pollMs : false;

  return useQuery<MeetingDetail>(
    {
      queryKey: meetingKeys.detail(epoch, id ?? ''),
      queryFn: ({ signal }) => getMeeting(transport, id!, signal),
      enabled: Boolean(id) && (options?.enabled ?? true) && canAccess('meetings'),
      refetchInterval,
      refetchIntervalInBackground: false,
    },
    queryClient
  );
}

function useInvalidateMeeting() {
  const queryClient = useMeetingQueryClient();
  const epoch = useSessionEpoch();
  return (id?: string, detail?: MeetingDetail) => {
    if (id && detail) {
      // The answer to a change can be older than what the page knows of the recording. Only a fetched meeting or an
      // event about a recording says what is recorded, so that field stays as it was, and the fetch below renews it.
      // Without a copy the field is left out, which says nothing, as from a server that does not send it.
      const { activeRecording: _answered, ...changed } = detail;
      queryClient.setQueryData<MeetingDetail>(meetingKeys.detail(epoch, id), (before) =>
        (before && 'activeRecording' in before ? { ...changed, activeRecording: before.activeRecording } : changed) as MeetingDetail
      );
    }
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: meetingKeys.list(epoch) }),
      id
        ? queryClient.invalidateQueries({ queryKey: meetingKeys.detail(epoch, id) })
        : Promise.resolve(),
    ]);
  };
}

export function useCreateMeeting() {
  const transport = useFeatureTransport('meetings');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: (body: CreateMeetingRequest) => createMeeting(transport, body),
      onSuccess: (data) => invalidate(data.id, data),
    },
    queryClient
  );
}

export function usePatchMeeting() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: ({ id, patch }: { id: string; patch: PatchMeetingRequest }) =>
        patchMeeting(transport, id, patch),
      onSuccess: (data, vars) => invalidate(vars.id, data),
    },
    queryClient
  );
}

export function useAddMeetingParticipants() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: ({ id, userIds }: { id: string; userIds: string[] }) =>
        addParticipants(transport, id, userIds),
      onSuccess: (data, vars) => invalidate(vars.id, data),
    },
    queryClient
  );
}

export function useAdmitParticipant() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: ({ id, userId }: { id: string; userId: string }) =>
        admitParticipant(transport, id, userId),
      onSuccess: (data, vars) => invalidate(vars.id, data),
    },
    queryClient
  );
}

export function useDenyParticipant() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: ({ id, userId }: { id: string; userId: string }) =>
        denyParticipant(transport, id, userId),
      onSuccess: (data, vars) => invalidate(vars.id, data),
    },
    queryClient
  );
}

export function useKickParticipant() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: ({ id, userId }: { id: string; userId: string }) =>
        kickParticipant(transport, id, userId),
      onSuccess: (data, vars) => invalidate(vars.id, data),
    },
    queryClient
  );
}

export function useMuteParticipant() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: ({ id, userId }: { id: string; userId: string }) =>
        muteParticipant(transport, id, userId),
      onSuccess: (_data, vars) => invalidate(vars.id),
    },
    queryClient
  );
}

export function useMuteAllParticipants() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: (id: string) => muteAll(transport, id),
      onSuccess: (_data, id) => invalidate(id),
    },
    queryClient
  );
}

export function useEndMeeting() {
  const transport = useFeatureTransport('meetings.host');
  const queryClient = useMeetingQueryClient();
  const invalidate = useInvalidateMeeting();

  return useMutation(
    {
      mutationFn: (id: string) => endMeeting(transport, id),
      onSuccess: (data, id) => invalidate(id, data),
    },
    queryClient
  );
}
