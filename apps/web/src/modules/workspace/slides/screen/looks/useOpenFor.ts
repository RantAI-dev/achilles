import { useState } from 'react';

/** Whether a menu is open for `on`: when what it was opened for goes or changes, it closes. */
export function useOpenFor(on: string) {
  const [held, setHeld] = useState({ on, open: false });
  // Stored during the render, so that no frame shows the menu open for other slides.
  if (held.on !== on) setHeld({ on, open: false });
  return [held.on === on && held.open, (open: boolean) => setHeld({ on, open })] as const;
}
