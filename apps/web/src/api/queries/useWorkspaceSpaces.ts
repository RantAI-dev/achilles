import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  createSpace,
  deleteSpace,
  getSpace,
  getWorkspaceSettings,
  listSpaceMembers,
  listSpaceRecovery,
  listSpaces,
  recoverSpace,
  removeSpaceMember,
  setSpaceMember,
  updateSpace,
  updateWorkspaceSettings,
  type CreateSpaceRequest,
  type PatchSpaceRequest,
  type PatchWorkspaceSettingsRequest,
  type SetSpaceMemberRequest,
  type SpaceMemberResponse,
  type SpaceRecoveryResponse,
  type SpaceResponse,
  type WorkspaceSettingsResponse,
} from '../clients/workspace';
import {
  invalidateSettingsReads,
  invalidateSpaceReads,
  useWorkspaceQueryClient,
  workspaceKeys,
  workspaceReadRetry,
} from './workspaceKeys';

export function useWorkspaceSpaces(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<SpaceResponse[]>(
    {
      queryKey: workspaceKeys.spaces(epoch),
      queryFn: ({ signal }) => listSpaces(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

export function useWorkspaceSpace(spaceId: string | null | undefined, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<SpaceResponse>(
    {
      queryKey: workspaceKeys.space(epoch, spaceId ?? ''),
      queryFn: ({ signal }) => getSpace(transport, spaceId!, signal),
      enabled: Boolean(spaceId) && (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

export function useSpaceMembers(spaceId: string | null | undefined, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<SpaceMemberResponse[]>(
    {
      queryKey: workspaceKeys.members(epoch, spaceId ?? ''),
      queryFn: ({ signal }) => listSpaceMembers(transport, spaceId!, signal),
      enabled: Boolean(spaceId) && (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

/** Locked Spaces an org owner or admin may take over. Refused for everyone else. */
export function useSpaceRecovery(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<SpaceRecoveryResponse[]>(
    {
      queryKey: workspaceKeys.recovery(epoch),
      queryFn: ({ signal }) => listSpaceRecovery(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

export function useWorkspaceSettings(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<WorkspaceSettingsResponse>(
    {
      queryKey: workspaceKeys.settings(epoch),
      queryFn: ({ signal }) => getWorkspaceSettings(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

/**
 * Puts one answered Space into the cached list and detail reads, so a screen that opens it at
 * once never flashes "not available" while the invalidation refetch is still in flight.
 */
function seedSpace(
  queryClient: ReturnType<typeof useWorkspaceQueryClient>,
  epoch: number,
  space: SpaceResponse
): void {
  queryClient.setQueryData<SpaceResponse[]>(workspaceKeys.spaces(epoch), (old) =>
    old ? (old.some((s) => s.id === space.id) ? old.map((s) => (s.id === space.id ? space : s)) : [...old, space]) : old
  );
  queryClient.setQueryData<SpaceResponse>(workspaceKeys.space(epoch, space.id), space);
}

export function useCreateSpace() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (body: CreateSpaceRequest) => createSpace(transport, body),
      onSuccess: (data) => {
        seedSpace(queryClient, epoch, data);
        void invalidateSpaceReads(queryClient, epoch);
      },
    },
    queryClient
  );
}

export function useUpdateSpace() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ spaceId, patch }: { spaceId: string; patch: PatchSpaceRequest }) =>
        updateSpace(transport, spaceId, patch),
      onSuccess: (data) => {
        seedSpace(queryClient, epoch, data);
        void invalidateSpaceReads(queryClient, epoch);
      },
    },
    queryClient
  );
}

export function useSetSpaceMember() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ spaceId, userId, body }: { spaceId: string; userId: string; body: SetSpaceMemberRequest }) =>
        setSpaceMember(transport, spaceId, userId, body),
      onSuccess: () => invalidateSpaceReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useRemoveSpaceMember() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ spaceId, userId }: { spaceId: string; userId: string }) =>
        removeSpaceMember(transport, spaceId, userId),
      onSuccess: () => invalidateSpaceReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useDeleteSpace() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (spaceId: string) => deleteSpace(transport, spaceId),
      onSuccess: (_data, spaceId) => {
        // Prune the deleted Space itself instead of invalidating by prefix: the settings
        // dialog and its members list are still unmounting here, and a prefix invalidation
        // would refetch their detail and members reads into a 404. Only the Space list
        // (exact) refetches, so sidebars drop the deleted Space at once.
        queryClient.setQueryData<SpaceResponse[]>(workspaceKeys.spaces(epoch), (old) =>
          old ? old.filter((s) => s.id !== spaceId) : old
        );
        void queryClient.cancelQueries({ queryKey: workspaceKeys.space(epoch, spaceId), exact: true });
        void queryClient.cancelQueries({ queryKey: workspaceKeys.members(epoch, spaceId), exact: true });
        void queryClient.invalidateQueries({ queryKey: workspaceKeys.spaces(epoch), exact: true });
        // Removing an active query recreates it under its observer and refetches the
        // deleted Space. The caller closes the dialog right after this mutates, so the
        // removal waits one tick for those observers to unmount first.
        setTimeout(() => {
          queryClient.removeQueries({ queryKey: workspaceKeys.space(epoch, spaceId), exact: true });
          queryClient.removeQueries({ queryKey: workspaceKeys.members(epoch, spaceId), exact: true });
        }, 0);
      },
    },
    queryClient
  );
}

export function useRecoverSpace() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (spaceId: string) => recoverSpace(transport, spaceId),
      onSuccess: (data) => {
        seedSpace(queryClient, epoch, data);
        void invalidateSpaceReads(queryClient, epoch);
      },
    },
    queryClient
  );
}

export function useUpdateWorkspaceSettings() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (body: PatchWorkspaceSettingsRequest) => updateWorkspaceSettings(transport, body),
      onSuccess: () => invalidateSettingsReads(queryClient, epoch),
    },
    queryClient
  );
}
