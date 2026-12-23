/** A peer's name shows for a moment after they move, and while their cell is hovered. */
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { onActive } from './gridKeys';
import type { Pos, SheetGridProps } from './types';

const SHOWN_FOR = 2000;

export function useNameTags(latest: RefObject<SheetGridProps>, hovered: () => Pos | null, redraw: () => void, peers: SheetGridProps['peers']) {
  const seen = useRef(new Map<string, { at: string; until: number }>());

  useLayoutEffect(() => {
    const now = Date.now();
    const ends = new Set<number>();
    for (const peer of peers) {
      const at = `${peer.active.row},${peer.active.col}`;
      let tag = seen.current.get(peer.id);
      if (tag?.at !== at) {
        tag = { at, until: now + SHOWN_FOR };
        seen.current.set(peer.id, tag);
      }
      if (tag.until > now) ends.add(tag.until);
    }
    // Set on every run, not only after a move: strict mode runs this twice and drops the first timers.
    const timers = [...ends].map((until) => window.setTimeout(redraw, until - now + 20));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [peers, redraw]);

  return useCallback(() => {
    const now = Date.now();
    const pointer = hovered();
    const { source, peers: current } = latest.current;
    return new Set(
      current
        .filter(
          (peer) =>
            (seen.current.get(peer.id)?.until ?? 0) > now || (pointer && onActive(source.merges, peer.active, pointer)),
        )
        .map((peer) => peer.id),
    );
  }, [hovered, latest]);
}
