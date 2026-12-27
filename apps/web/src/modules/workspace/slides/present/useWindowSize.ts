import { useSyncExternalStore } from 'react';

/** The inner size of a window, the app's own or the presenter's. */
export function useWindowSize(win: Window): [width: number, height: number] {
  const size = useSyncExternalStore(
    (changed) => {
      win.addEventListener('resize', changed);
      return () => win.removeEventListener('resize', changed);
    },
    () => `${win.innerWidth}x${win.innerHeight}`,
  );
  const [width, height] = size.split('x').map(Number);
  return [width, height];
}
