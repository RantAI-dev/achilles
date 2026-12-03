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

export function useCreateTeam() {
  const transport = useFeatureTransport('admin.teams');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();

  return useMutation(
    {
      mutationFn: (body: CreateTeamRequest) => createTeam(transport, body),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useUpdateTeam() {
  const transport = useFeatureTransport('admin.teams');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();

  return useMutation(
    {
      mutationFn: ({ teamId, patch }: { teamId: string; patch: PatchTeamRequest }) =>
        updateTeam(transport, teamId, patch),
      onSuccess: (_data, vars) => invalidate(vars.teamId),
    },
    queryClient
  );
}

export function useDeleteTeam() {
  const transport = useFeatureTransport('admin.teams');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();

  return useMutation(
    {
      mutationFn: (teamId: string) => deleteTeam(transport, teamId),
      onSuccess: (_data, teamId) => invalidate(teamId),
    },
    queryClient
  );
}

export function useAddTeamMember() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();

  return useMutation(
    {
      mutationFn: ({ teamId, userId }: { teamId: string; userId: string }) =>
        addTeamMember(transport, teamId, { userId }),
      onSuccess: (_data, vars) => invalidate(vars.teamId),
    },
    queryClient
  );
}

export function useRemoveTeamMember() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateTeams();

  return useMutation(
    {
      mutationFn: ({ teamId, userId }: { teamId: string; userId: string }) =>
        removeTeamMember(transport, teamId, userId),
      onSuccess: (_data, vars) => invalidate(vars.teamId),
    },
    queryClient
  );
}
