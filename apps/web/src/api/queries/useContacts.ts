import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  acceptExternalContact,
  blockExternalContact,
  deleteExternalContact,
  listDirectory,
  listExternalContacts,
  requestExternalContact,
  type CreateExternalContactRequest,
  type DirectoryEntryResponse,
  type ExternalContact,
  type ExternalContactDirection,
  type ExternalContactStatus,
} from '../clients/contacts';
import { dirKeys, useDirectoryQueryClient } from './queryKeys';

export interface ExternalContactFilters {
  status?: ExternalContactStatus;
  direction?: ExternalContactDirection;
}

export function useDirectory(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('contacts');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<DirectoryEntryResponse[]>(
    {
      queryKey: dirKeys.directory(epoch),
      queryFn: ({ signal }) => listDirectory(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('contacts'),
    },
    queryClient
  );
}

export function useExternalContacts(
  filters?: ExternalContactFilters,
  options?: { enabled?: boolean }
) {
  const transport = useFeatureTransport('contacts');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();
  const status = filters?.status;
  const direction = filters?.direction;

  const select = useCallback(
    (rows: ExternalContact[]) => {
      if (!status && !direction) return rows;
      return rows.filter(
        (r) =>
          (status === undefined || r.status === status) &&
          (direction === undefined || r.direction === direction)
      );
    },
    [status, direction]
  );

  return useQuery<ExternalContact[]>(
    {
      queryKey: dirKeys.externalContacts(epoch),
      queryFn: ({ signal }) => listExternalContacts(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('contacts'),
      select,
    },
    queryClient
  );
}

function useInvalidateExternalContacts() {
  const queryClient = useDirectoryQueryClient();
  const epoch = useSessionEpoch();
  return () => queryClient.invalidateQueries({ queryKey: dirKeys.externalContacts(epoch) });
}

export function useRequestExternalContact() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateExternalContacts();

  return useMutation(
    {
      mutationFn: (body: CreateExternalContactRequest) => requestExternalContact(transport, body),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useAcceptExternalContact() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateExternalContacts();

  return useMutation(
    {
      mutationFn: (id: string) => acceptExternalContact(transport, id),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useBlockExternalContact() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateExternalContacts();

  return useMutation(
    {
      mutationFn: (id: string) => blockExternalContact(transport, id),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}

export function useRemoveExternalContact() {
  const transport = useFeatureTransport('contacts');
  const queryClient = useDirectoryQueryClient();
  const invalidate = useInvalidateExternalContacts();

  return useMutation(
    {
      mutationFn: (id: string) => deleteExternalContact(transport, id),
      onSuccess: () => invalidate(),
    },
    queryClient
  );
}
