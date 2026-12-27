/* Whether the transition of the last move still runs. */
import { useEffect, useState } from 'react';
import { useMediaQuery } from '../../../../lib/useMediaQuery';
import type { Page } from '../deck';

export function useTransition(page: Page | null, left: { id: string } | null, move: number) {
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [done, setDone] = useState(0);
  const ms = page && page.transition.type !== 'none' ? page.transition.ms : 0;
  const running = !!left && !still && ms > 0 && done !== move;

  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => setDone(move), ms);
    return () => clearTimeout(timer);
  }, [running, move, ms]);

  return { running, finish: () => setDone(move) };
}
