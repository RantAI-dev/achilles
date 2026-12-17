import { useLayoutEffect } from 'react';

/** The session, person and module on screen now, for work that outlives the screen that started it. */
export interface LiveSession {
  epoch: number;
  userId: string;
  activeModule: string | null;
}

let live: LiveSession = { epoch: 0, userId: '', activeModule: null };

export function getLiveSession(): LiveSession {
  return live;
}

/** Written by the provider that is always mounted; gone with it, so a late answer finds nobody. */
export function useLiveSessionWriter(epoch: number, userId: string, activeModule: string | null): void {
  useLayoutEffect(() => {
    live = { epoch, userId, activeModule };
  }, [epoch, userId, activeModule]);
  useLayoutEffect(
    () => () => {
      live = { epoch: -1, userId: '', activeModule: null };
    },
    []
  );
}
