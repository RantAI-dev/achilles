import type { QueryClient } from '@tanstack/react-query';
import { createFallbackQueryClient, useFeatureQueryClient } from './queryClients';

/** Query keys of the Calendar module; every write invalidates `cal.all` or one branch of it. */
export const calKeys = {
  all: (epoch: number) => ['cal', epoch] as const,
  settings: (epoch: number) => ['cal', epoch, 'settings'] as const,
  holidays: (epoch: number) => ['cal', epoch, 'holidays'] as const,
  rooms: (epoch: number, includeArchived: boolean) => ['cal', epoch, 'rooms', includeArchived] as const,
  roomsAll: (epoch: number) => ['cal', epoch, 'rooms'] as const,
  events: (epoch: number, fromAt: string, toAt: string, includeCancelled: boolean) =>
    ['cal', epoch, 'events', fromAt, toAt, includeCancelled] as const,
  eventsAll: (epoch: number) => ['cal', epoch, 'events'] as const,
  event: (epoch: number, eventId: string) => ['cal', epoch, 'events', 'one', eventId] as const,
  freeBusy: (epoch: number, userIds: readonly string[], fromAt: string, toAt: string) =>
    ['cal', epoch, 'freeBusy', userIds.join(','), fromAt, toAt] as const,
  freeBusyAll: (epoch: number) => ['cal', epoch, 'freeBusy'] as const,
  timeline: (epoch: number, fromAt: string, toAt: string) => ['cal', epoch, 'timeline', fromAt, toAt] as const,
  timelineAll: (epoch: number) => ['cal', epoch, 'timeline'] as const,
  availability: (epoch: number, userId: string) => ['cal', epoch, 'availability', userId] as const,
  media: (epoch: number, roomId: string) => ['cal', epoch, 'media', roomId] as const,
  mediaUrl: (epoch: number, mediaId: string, variant: 'original' | 'thumbnail' = 'original') =>
    ['cal', epoch, 'mediaUrl', mediaId, variant] as const,
};

export const calendarQueryClient = createFallbackQueryClient('cal');

export function useCalendarQueryClient(): QueryClient {
  return useFeatureQueryClient(calendarQueryClient);
}
