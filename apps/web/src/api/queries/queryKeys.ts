import { QueryClient, QueryClientContext } from '@tanstack/react-query';
import { useContext } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

export const dirKeys = {
  all: (epoch: number) => ['dir', epoch] as const,
  adminUsers: (epoch: number) => ['dir', epoch, 'adminUsers'] as const,
  teams: (epoch: number) => ['dir', epoch, 'teams'] as const,
  teamMembersAll: (epoch: number) => ['dir', epoch, 'teamMembers'] as const,
  teamMembers: (epoch: number, teamId: string) => ['dir', epoch, 'teamMembers', teamId] as const,
  directory: (epoch: number) => ['dir', epoch, 'directory'] as const,
  externalContacts: (epoch: number) => ['dir', epoch, 'externalContacts'] as const,
  departments: (epoch: number) => ['dir', epoch, 'departments'] as const,
  userGroups: (epoch: number) => ['dir', epoch, 'userGroups'] as const,
  userGroupMembersAll: (epoch: number) => ['dir', epoch, 'userGroupMembers'] as const,
  userGroupMembers: (epoch: number, groupId: string) => ['dir', epoch, 'userGroupMembers', groupId] as const,
};

// Fallback client for DOM tests that mount modules without a QueryClientProvider.
export const directoryQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
    },
  },
});

registerStoreReset(() => {
  directoryQueryClient.removeQueries({
    predicate: (q) => q.queryKey[0] === 'dir',
  });
});

export function useDirectoryQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? directoryQueryClient;
}
