import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  deactivateUser,
  inviteUser,
  issuePasswordReset,
  listAdminUsers,
  reactivateUser,
  resendInvite,
  setUserManager,
  type AdminUserResponse,
  type InviteUserRequest,
} from '../clients/adminUsers';
import { dirKeys, useDirectoryQueryClient } from './queryKeys';

export function useAdminUsers(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('admin.users');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<AdminUserResponse[]>(
    {
      queryKey: dirKeys.adminUsers(epoch),
      queryFn: ({ signal }) => listAdminUsers(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('admin.users'),
    },
    queryClient
  );
}

function useInvalidateUsers() {
  const queryClient = useDirectoryQueryClient();
  const epoch = useSessionEpoch();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: dirKeys.adminUsers(epoch) }),
      queryClient.invalidateQueries({ queryKey: dirKeys.directory(epoch) }),
    ]);
}

export function useInviteUser() {
  const transport = useFeatureTransport('admin.users');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUsers();

  return useMutation(
    {
      mutationFn: (body: InviteUserRequest) => inviteUser(transport, body),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useDeactivateUser() {
  const transport = useFeatureTransport('admin.users');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUsers();

  return useMutation(
    {
      mutationFn: (userId: string) => deactivateUser(transport, userId),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useReactivateUser() {
  const transport = useFeatureTransport('admin.users');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUsers();

  return useMutation(
    {
      mutationFn: (userId: string) => reactivateUser(transport, userId),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useIssuePasswordReset() {
  const transport = useFeatureTransport('admin.users');
  const queryClient = useDirectoryQueryClient();

  return useMutation(
    {
      mutationFn: (userId: string) => issuePasswordReset(transport, userId),
    },
    queryClient
  );
}

export function useResendInvite() {
  const transport = useFeatureTransport('admin.users');
  const queryClient = useDirectoryQueryClient();

  return useMutation(
    {
      mutationFn: (userId: string) => resendInvite(transport, userId),
    },
    queryClient
  );
}

export function useSetUserManager() {
  const transport = useFeatureTransport('admin.users');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateUsers();

  return useMutation(
    {
      mutationFn: ({ userId, managerId }: { userId: string; managerId: string | null }) =>
        setUserManager(transport, userId, { managerId }),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}
