import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  createSpace,
  getSpace,
  getWorkspaceSettings,
  listSpaceMembers,
  listSpaces,
  removeSpaceMember,
  setSpaceMember,
  updateSpace,
  updateWorkspaceSettings,
  type CreateSpaceRequest,
  type PatchSpaceRequest,
  type PatchWorkspaceSettingsRequest,
  type SetSpaceMemberRequest,
  type SpaceMemberResponse,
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

export function useCreateSpace() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (body: CreateSpaceRequest) => createSpace(transport, body),
      onSuccess: () => invalidateSpaceReads(queryClient, epoch),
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
      onSuccess: () => invalidateSpaceReads(queryClient, epoch),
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
