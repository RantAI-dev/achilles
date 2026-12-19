import { useLayoutEffect, useState } from 'react';

/** The Drive's two layouts; List is the default a person starts from. */
export type DriveLayout = 'grid' | 'list';

const viewKey = (userId: string) => `achilles.drive.view.v1.${userId}`;

/** Anything not exactly Grid (nothing saved, an unknown value, refused storage) is List. */
function readLayout(userId: string): DriveLayout {
  try {
    return window.localStorage.getItem(viewKey(userId)) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

/**
 * One person's Drive layout, saved on this device like the Home and rail choices, so two
 * people on one browser do not share it. A browser that refuses storage keeps the choice
 * for this session only.
 */
export function useDriveLayout(userId: string) {
  const [layout, setLayoutState] = useState<DriveLayout>(() => readLayout(userId));
  useLayoutEffect(() => {
    setLayoutState(readLayout(userId));
  }, [userId]);

  return [
    layout,
    (next: DriveLayout) => {
      setLayoutState(next);
      try {
        window.localStorage.setItem(viewKey(userId), next);
      } catch {
        // Private windows can refuse storage; the choice then lasts for this session only.
      }
    },
  ] as const;
}
