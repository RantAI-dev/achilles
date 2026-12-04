import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  createDepartment,
  deleteDepartment,
  listDepartments,
  updateDepartment,
  type CreateDepartmentRequest,
  type DepartmentResponse,
  type PatchDepartmentRequest,
} from '../clients/departments';
import { dirKeys, useDirectoryQueryClient } from './queryKeys';

/** Every department of the caller's org, flat; `memberCount` counts direct members only. */
export function useDepartments(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('contacts.departments');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<DepartmentResponse[]>(
    {
      queryKey: dirKeys.departments(epoch),
      queryFn: ({ signal }) => listDepartments(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('contacts.departments'),
    },
    queryClient
  );
}

function useInvalidateDepartments() {
  const queryClient = useDirectoryQueryClient();
  const epoch = useSessionEpoch();
  return () => queryClient.invalidateQueries({ queryKey: dirKeys.departments(epoch) });
}

export function useCreateDepartment() {
  const transport = useFeatureTransport('admin.departments');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateDepartments();
  return useMutation(
    {
      mutationFn: (body: CreateDepartmentRequest) => createDepartment(transport, body),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useUpdateDepartment() {
  const transport = useFeatureTransport('admin.departments');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateDepartments();
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: PatchDepartmentRequest }) =>
        updateDepartment(transport, id, body),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useDeleteDepartment() {
  const transport = useFeatureTransport('admin.departments');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateDepartments();
  return useMutation(
    {
      mutationFn: (id: string) => deleteDepartment(transport, id),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}
