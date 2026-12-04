import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import type { DirectoryEntryResponse } from '../clients/contacts';
import {
  addUserGroupMember,
  createUserGroup,
  deleteUserGroup,
  listUserGroupMembers,
  listUserGroups,
  removeUserGroupMember,
  updateUserGroup,
  type CreateUserGroupRequest,
  type PatchUserGroupRequest,
  type UserGroupResponse,
} from '../clients/userGroups';
import { dirKeys, useDirectoryQueryClient } from './queryKeys';

export function useUserGroups(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('contacts.groups');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<UserGroupResponse[]>(
    {
      queryKey: dirKeys.userGroups(epoch),
      queryFn: ({ signal }) => listUserGroups(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('contacts.groups'),
    },
    queryClient
  );
}

/** A group resolved to its active members (invited and deactivated members are left out). */
export function useUserGroupMembers(groupId: string | null | undefined, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('contacts.groups');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<DirectoryEntryResponse[]>(
    {
      queryKey: dirKeys.userGroupMembers(epoch, groupId ?? ''),
      queryFn: ({ signal }) => listUserGroupMembers(transport, groupId!, signal),
      enabled: Boolean(groupId) && (options?.enabled ?? true) && canAccess('contacts.groups'),
    },
    queryClient
  );
}

function useInvalidateUserGroups() {
  const queryClient = useDirectoryQueryClient();
  const epoch = useSessionEpoch();
  return (groupId?: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: dirKeys.userGroups(epoch) }),
      queryClient.invalidateQueries({
        queryKey: groupId ? dirKeys.userGroupMembers(epoch, groupId) : dirKeys.userGroupMembersAll(epoch),
      }),
    ]);
}

export function useCreateUserGroup() {
  const transport = useFeatureTransport('admin.groups');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUserGroups();
  return useMutation(
    {
      mutationFn: (body: CreateUserGroupRequest) => createUserGroup(transport, body),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useUpdateUserGroup() {
  const transport = useFeatureTransport('admin.groups');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUserGroups();
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: PatchUserGroupRequest }) =>
        updateUserGroup(transport, id, body),
      onSuccess: (_data, vars) => invalidate(vars.id),
    },
    queryClient
  );
}

export function useDeleteUserGroup() {
  const transport = useFeatureTransport('admin.groups');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUserGroups();
  return useMutation(
    {
      mutationFn: (id: string) => deleteUserGroup(transport, id),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useAddUserGroupMember() {
  const transport = useFeatureTransport('admin.groups');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUserGroups();
  return useMutation(
    {
      mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) =>
        addUserGroupMember(transport, groupId, userId),
      onSuccess: (_data, vars) => invalidate(vars.groupId),
    },
    queryClient
  );
}

export function useRemoveUserGroupMember() {
  const transport = useFeatureTransport('admin.groups');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUserGroups();
  return useMutation(
    {
      mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) =>
        removeUserGroupMember(transport, groupId, userId),
      onSuccess: (_data, vars) => invalidate(vars.groupId),
    },
    queryClient
  );
}
