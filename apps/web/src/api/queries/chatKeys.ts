import type { QueryClient } from '@tanstack/react-query';
import { createFallbackQueryClient, useFeatureQueryClient } from './queryClients';

/** Chat query keys; the session epoch isolates one persona's cache from the next. */
export const chatKeys = {
  all: (epoch: number) => ['chat', epoch] as const,
  /** `Conversation[]`, every page, deduplicated by id, newest activity first. */
  conversations: (epoch: number) => ['chat', epoch, 'conversations'] as const,
  /** `Member[]` of one conversation. */
  members: (epoch: number, id: string) => ['chat', epoch, 'members', id] as const,
  /** `MessageLog` (modules/chat/state/messageLog.ts) of one conversation. */
  messages: (epoch: number, id: string) => ['chat', epoch, 'messages', id] as const,
};

export const chatQueryClient = createFallbackQueryClient('chat');

export function useChatQueryClient(): QueryClient {
  return useFeatureQueryClient(chatQueryClient);
}
