import type { QueryClient } from '@tanstack/react-query';
import { createFallbackQueryClient, useFeatureQueryClient } from './queryClients';

/** Meetings query keys; the session epoch isolates one persona's cache from the next. */
export const meetingKeys = {
  all: (epoch: number) => ['meetings', epoch] as const,
  list: (epoch: number) => ['meetings', epoch, 'list'] as const,
  detail: (epoch: number, id: string) => ['meetings', epoch, 'detail', id] as const,
  recordings: (epoch: number, id: string) => ['meetings', epoch, 'recordings', id] as const,
};

export const meetingQueryClient = createFallbackQueryClient('meetings');

export function useMeetingQueryClient(): QueryClient {
  return useFeatureQueryClient(meetingQueryClient);
}
