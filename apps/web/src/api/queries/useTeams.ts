import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  listTeamMembers,
  listTeams,
  removeTeamMember,
  updateTeam,
  type CreateTeamRequest,
  type PatchTeamRequest,
  type TeamMemberResponse,
  type TeamResponse,
} from '../clients/teams';
import { dirKeys, useDirectoryQueryClient } from './queryKeys';
import { useCalendarQueryClient } from './calendarKeys';
import { EVENT_READS, isIdempotentCreate, type IdempotentCreate } from './useCalendar';
import { meetingKeys, useMeetingQueryClient } from './meetingKeys';
import { invalidateSpaceReads, useWorkspaceQueryClient } from './workspaceKeys';

export function useTeams(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('contacts');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<TeamResponse[]>(
    {
      queryKey: dirKeys.teams(epoch),
      queryFn: ({ signal }) => listTeams(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('contacts'),
    },
    queryClient
  );
}

export function useTeamMembers(
  teamId: string | null | undefined,
  options?: { enabled?: boolean }
) {
  const transport = useFeatureTransport('contacts');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<TeamMemberResponse[]>(
    {
      queryKey: dirKeys.teamMembers(epoch, teamId ?? ''),
      queryFn: ({ signal }) => listTeamMembers(transport, teamId!, signal),
      enabled: Boolean(teamId) && (options?.enabled ?? true) && canAccess('contacts'),
    },
    queryClient
  );
}

function useInvalidateTeams() {
  const queryClient = useDirectoryQueryClient();
  const epoch = useSessionEpoch();
  return (teamId?: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: dirKeys.teams(epoch) }),
      queryClient.invalidateQueries({
        queryKey: teamId ? dirKeys.teamMembers(epoch, teamId) : dirKeys.teamMembersAll(epoch),
      }),
      queryClient.invalidateQueries({ queryKey: dirKeys.directory(epoch) }),
    ]);
}

/** Team membership decides who sees the team's Space and its files, so Space reads refresh with it. */
function useInvalidateSpaceReads() {
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  return () => invalidateSpaceReads(queryClient, epoch);
}

export function useCreateTeam() {
  const transport = useFeatureTransport('admin.teams');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();

  return useMutation(
    {
      mutationFn: (input: IdempotentCreate<CreateTeamRequest>) =>
        isIdempotentCreate(input)
          ? createTeam(transport, input.body, input.idempotencyKey)
          : createTeam(transport, input),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useUpdateTeam() {
  const transport = useFeatureTransport('admin.teams');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();
  const invalidateSpaces = useInvalidateSpaceReads();

  return useMutation(
    {
      mutationFn: ({ teamId, patch }: { teamId: string; patch: PatchTeamRequest }) =>
        updateTeam(transport, teamId, patch),
      // A new lead changes who sees the team's Space, and a new default Space changes
      // which Space the team views show; a new name does neither.
      onSuccess: (_data, vars) =>
        Promise.all([
          invalidate(vars.teamId),
          vars.patch.leadId || 'defaultSpaceId' in vars.patch ? invalidateSpaces() : undefined,
        ]),
    },
    queryClient
  );
}

export function useDeleteTeam() {
  const transport = useFeatureTransport('admin.teams');
  const queryClient = useDirectoryQueryClient();
  const calendarQueryClient = useCalendarQueryClient();
  const meetingQueryClient = useMeetingQueryClient();
  const epoch = useSessionEpoch();
  const invalidate = useInvalidateTeams();
  const invalidateSpaces = useInvalidateSpaceReads();

  return useMutation(
    {
      mutationFn: (teamId: string) => deleteTeam(transport, teamId),
      onSuccess: async (_data, teamId) => {
        await invalidate(teamId);
        // The team's calendar events are deleted with it (and their meetings end), so the
        // calendar and meetings reads refresh next to the team reads. Each module's reads
        // live on its own query client when no provider client is mounted.
        await Promise.all([
          ...EVENT_READS.map((prefix) => calendarQueryClient.invalidateQueries({ queryKey: prefix(epoch) })),
          meetingQueryClient.invalidateQueries({ queryKey: meetingKeys.list(epoch) }),
          invalidateSpaces(),
        ]);
      },
    },
    queryClient
  );
}

export function useAddTeamMember() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();
  const invalidateSpaces = useInvalidateSpaceReads();

  return useMutation(
    {
      mutationFn: ({ teamId, userId }: { teamId: string; userId: string }) =>
        addTeamMember(transport, teamId, { userId }),
      onSuccess: (_data, vars) => Promise.all([invalidate(vars.teamId), invalidateSpaces()]),
    },
    queryClient
  );
}

export function useRemoveTeamMember() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();
  const invalidateSpaces = useInvalidateSpaceReads();

  return useMutation(
    {
      mutationFn: ({ teamId, userId }: { teamId: string; userId: string }) =>
        removeTeamMember(transport, teamId, userId),
      onSuccess: (_data, vars) => Promise.all([invalidate(vars.teamId), invalidateSpaces()]),
    },
    queryClient
  );
}
