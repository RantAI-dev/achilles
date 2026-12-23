/* How long the show has run. It is the show's, so it outlasts the window that shows it. */
import { useState } from 'react';

export function useTimer() {
  const [timer, setTimer] = useState<{ spent: number; since: number | null }>(() => ({ spent: 0, since: Date.now() }));
  const { spent, since } = timer;
  return {
    running: since !== null,
    seconds: (now: number) => Math.floor((spent + (since === null ? 0 : Math.max(0, now - since))) / 1000),
    toggle: () =>
      setTimer((was) => (was.since === null ? { ...was, since: Date.now() } : { spent: was.spent + Date.now() - was.since, since: null })),
    restart: () => setTimer((was) => ({ spent: 0, since: was.since === null ? null : Date.now() })),
  };
}

export type Timer = ReturnType<typeof useTimer>;
