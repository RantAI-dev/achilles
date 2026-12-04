import { useEffect, useRef } from 'react';
import type { MessageLog } from './messageLog';
import { mainTimeline } from './messagePatches';

export const MIN_VISIBLE_ROOTS = 20;
export const MAX_EXTRA_PAGES = 3;

/**
 * True when the main timeline shows fewer than `MIN_VISIBLE_ROOTS` messages and an older page may
 * still bring more. Replies take seq numbers too, so a busy thread can fill a page with hidden rows.
 */
export function needsOlderPage(log: MessageLog | undefined, extraPagesLoaded: number): boolean {
  if (!log || !log.loaded || !log.hasOlder) return false;
  if (extraPagesLoaded >= MAX_EXTRA_PAGES) return false;
  return mainTimeline(log.messages).length < MIN_VISIBLE_ROOTS;
}

/** Loads older pages for `conversationId` until the timeline has enough visible messages. */
export function useFillTimeline(
  conversationId: string | null,
  log: MessageLog | undefined,
  loadOlder: (conversationId: string) => Promise<unknown>
): void {
  const extra = useRef(0);
  const busy = useRef(false);

  useEffect(() => {
    extra.current = 0;
  }, [conversationId]);

  useEffect(() => {
    if (!conversationId || busy.current || !needsOlderPage(log, extra.current)) return;
    busy.current = true;
    extra.current += 1;
    void loadOlder(conversationId).finally(() => {
      busy.current = false;
    });
  }, [conversationId, log, loadOlder]);
}
