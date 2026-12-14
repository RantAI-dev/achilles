import { useCallback, useLayoutEffect, useRef, useState, type RefObject, type UIEvent } from 'react';

/** Within this many px of the bottom, the view counts as "at the bottom" and stays pinned there. */
export const AT_BOTTOM_PX = 80;

export interface TimelineScrollInput {
  /** Changes when the timeline shows another conversation or thread. */
  scopeKey: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** The oldest and newest message ids in the timeline, `null` while it is empty. */
  firstId: string | null;
  lastId: string | null;
  /** Unsent messages. The count grows when the person sends one. */
  pendingCount: number;
  /** A quote jump or highlight is scrolling to a target; auto-stick must not pull the view away. */
  highlightActive: boolean;
  /** The sender of the newest message; an arrival from `selfUserId` always scrolls to the bottom. */
  lastSenderId?: string | null;
  selfUserId?: string;
}

export interface TimelineScroll {
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  showJumpToLatest: boolean;
  jumpToLatest: () => void;
  /**
   * Whether the view sits at the bottom right now, including the commit that just landed a new
   * message pinned there. Callers that must react to an arrival after the render (a read mark)
   * read this instead of guessing from `showJumpToLatest`.
   */
  isAtBottom: boolean;
}

interface ViewMetrics {
  scrollTop: number;
  scrollHeight: number;
  atBottom: boolean;
}

interface SeenState {
  scopeKey: string;
  firstId: string | null;
  lastId: string | null;
  pendingCount: number;
}

function measure(el: HTMLElement): ViewMetrics {
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
  return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, atBottom: distance <= AT_BOTTOM_PX };
}

function scrollToBottom(el: HTMLElement): void {
  el.scrollTop = el.scrollHeight;
}

/**
 * Messenger scroll behaviour for a message timeline (docs/chat.md "W2-21 additions").
 *
 * - Opening a conversation, or its first messages arriving, lands at the newest message.
 * - Sending a message always scrolls to the newest message.
 * - A message arriving while the view is at the bottom keeps the view there. Away from the bottom
 *   it leaves the view alone and shows "Jump to latest".
 * - Older messages prepended at the top keep the visible message in place.
 * - While a quote jump highlights a target, an arrival does not move the view.
 *
 * The scroller must use `onScroll` from the result and should set `overflow-anchor: none`, so the
 * browser does not also shift the view when messages are prepended.
 */
export function useTimelineScroll({
  scopeKey,
  scrollRef,
  firstId,
  lastId,
  pendingCount,
  highlightActive,
  lastSenderId = null,
  selfUserId,
}: TimelineScrollInput): TimelineScroll {
  const seen = useRef<SeenState | null>(null);
  const view = useRef<ViewMetrics | null>(null);
  const highlightRef = useRef(highlightActive);
  const observer = useRef<ResizeObserver | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);

  // A resize, a late image or a font changes the scroller or its content without a new message.
  // The observer re-pins only a view that was at the bottom before the change.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (!el || !view.current?.atBottom || highlightRef.current) return;
      scrollToBottom(el);
      view.current = measure(el);
      setIsAtBottom(view.current.atBottom);
    });
    observer.current = ro;
    return () => {
      ro.disconnect();
      observer.current = null;
    };
  }, [scrollRef]);

  // Every commit: the scroller and its current children are observed (observing twice is a no-op).
  useLayoutEffect(() => {
    const ro = observer.current;
    const el = scrollRef.current;
    if (!ro || !el) return;
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
  });

  // Runs after each commit, before paint. The metrics in `view` were read before this commit's DOM
  // changes, so they describe the view the person was looking at.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prev = seen.current;
    const before = view.current;

    if (!prev || prev.scopeKey !== scopeKey || (!prev.lastId && lastId)) {
      // A new scope lands at the bottom unless a highlight for this scope's own messages is active.
      // Callers pass `highlightActive` only for a target in this timeline, so a stale highlight from the
      // old scope does not stop the landing.
      if (lastId && !highlightActive) scrollToBottom(el);
      setShowJumpToLatest(false);
    } else if (pendingCount > prev.pendingCount) {
      scrollToBottom(el);
      setShowJumpToLatest(false);
    } else {
      // Older messages prepended: keep the visible message in place, whatever the tail did.
      if (firstId !== prev.firstId && prev.firstId !== null && before) {
        el.scrollTop = el.scrollHeight - before.scrollHeight + before.scrollTop;
      }
      if (lastId !== prev.lastId && lastId) {
        const mine = selfUserId !== undefined && lastSenderId === selfUserId;
        if (mine) {
          scrollToBottom(el);
          setShowJumpToLatest(false);
        } else if (before?.atBottom) {
          if (!highlightActive) scrollToBottom(el);
        } else {
          setShowJumpToLatest(true);
        }
      }
    }

    seen.current = { scopeKey, firstId, lastId, pendingCount };
    view.current = measure(el);
    setIsAtBottom(view.current.atBottom);
    highlightRef.current = highlightActive;
  }, [scrollRef, scopeKey, firstId, lastId, pendingCount, highlightActive, lastSenderId, selfUserId]);

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const metrics = measure(event.currentTarget);
    view.current = metrics;
    setIsAtBottom(metrics.atBottom);
    if (metrics.atBottom) setShowJumpToLatest(false);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    scrollToBottom(el);
    view.current = measure(el);
    setIsAtBottom(view.current.atBottom);
    setShowJumpToLatest(false);
  }, [scrollRef]);

  return { onScroll, showJumpToLatest, jumpToLatest, isAtBottom };
}
