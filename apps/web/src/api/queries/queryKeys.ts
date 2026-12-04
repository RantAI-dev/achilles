import type { QueryClient } from '@tanstack/react-query';
import { createFallbackQueryClient, useFeatureQueryClient } from './queryClients';

export const dirKeys = {
  all: (epoch: number) => ['dir', epoch] as const,
  adminUsers: (epoch: number) => ['dir', epoch, 'adminUsers'] as const,
  teams: (epoch: number) => ['dir', epoch, 'teams'] as const,
  teamMembersAll: (epoch: number) => ['dir', epoch, 'teamMembers'] as const,
  teamMembers: (epoch: number, teamId: string) => ['dir', epoch, 'teamMembers', teamId] as const,
  directory: (epoch: number) => ['dir', epoch, 'directory'] as const,
  externalContacts: (epoch: number) => ['dir', epoch, 'externalContacts'] as const,
};

export const directoryQueryClient = createFallbackQueryClient('dir');

export function useDirectoryQueryClient(): QueryClient {
  return useFeatureQueryClient(directoryQueryClient);
}
