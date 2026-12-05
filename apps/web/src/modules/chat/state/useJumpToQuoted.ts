import { useCallback, useRef } from 'react';
import { toast } from 'sonner';
import type { Message, QuotedMessage } from '../../../api/clients/chat';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import type { MessageLog } from './messageLog';
import { useChatActions } from './useChat';

/** How many older pages a quote jump may load before giving up (W2-17). */
export const MAX_QUOTE_JUMP_PAGES = 10;
export const QUOTE_HIGHLIGHT_MS = 2000;

export interface QuoteJumpScope {
  /** Returns the target when it is already rendered in this scope (a thread list, say). */
  findLoaded?: (messageId: string) => Message | null;
  /** Loads one older page in this scope; the default pages the conversation's main log. */
  loadOlderPage?: () => Promise<unknown>;
  hasOlder?: () => boolean;
}

/**
 * Resolves a quote's target for a jump: from the loaded messages first, then by paging older
 * pages (up to `MAX_QUOTE_JUMP_PAGES`). When it still is not there the toast says so and the
 * promise resolves null, so the caller never highlights.
 */
export function useJumpToQuoted(
  conversationId: string,
  scope?: QuoteJumpScope
): (quoted: QuotedMessage) => Promise<Message | null> {
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const chatActions = useChatActions();
  // Read through a ref so a paging loop sees the latest loaded messages after each awaited page
  // instead of the snapshot captured when the jump started.
  const scopeRef = useRef<QuoteJumpScope | undefined>(scope);
  scopeRef.current = scope;

  return useCallback(
    async (quoted: QuotedMessage): Promise<Message | null> => {
      // An unavailable quote is not clickable; a missing id cannot be resolved either.
      if (!conversationId || !quoted.isAvailable || !quoted.messageId) return null;
      const messageId = quoted.messageId;

      const defaultFind = (id: string): Message | null => {
        const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, conversationId));
        return log?.messages.find((m) => m.id === id) ?? null;
      };
      const defaultHasOlder = (): boolean => {
        const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, conversationId));
        return Boolean(log?.hasOlder && log.olderCursor);
      };
      // Each step re-reads the scope through the ref: a page that just merged changes what the
      // scope reports, and the loop must see that, not the snapshot from when the jump began.
      const findLoaded = (id: string): Message | null =>
        scopeRef.current?.findLoaded?.(id) ?? defaultFind(id);
      const hasOlder = (): boolean => scopeRef.current?.hasOlder?.() ?? defaultHasOlder();
      const loadOlderPage = (): Promise<unknown> =>
        scopeRef.current?.loadOlderPage?.() ?? chatActions.loadOlder(conversationId);

      let found = findLoaded(messageId);
      if (found) return found;

      for (let page = 0; page < MAX_QUOTE_JUMP_PAGES && hasOlder(); page += 1) {
        try {
          await loadOlderPage();
        } catch {
          // A failed page ends the jump; the toast below is the one message the user sees.
          break;
        }
        found = findLoaded(messageId);
        if (found) return found;
      }

      toast("Couldn't reach that message.");
      return null;
    },
    [conversationId, queryClient, epoch, chatActions]
  );
}
