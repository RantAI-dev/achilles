import { useLayoutEffect, useRef } from 'react';
import type { ModuleId } from '../../../types/achilles';

/** Modules whose module menu is the page itself on a phone: their list fills the screen until an item opens. */
export const PHONE_LIST_MODULES: readonly ModuleId[] = ['chat', 'meetings'];

/** Whether the module menu opens in the side drawer on a phone (every module with a menu but the list ones). */
export const opensMenuAsSheet = (module: ModuleId | null) =>
  module !== null && module !== 'home' && !PHONE_LIST_MODULES.includes(module);

/**
 * On a phone the module menu is a drawer, so every module opens with it closed; chat and meetings
 * show their list in the menu slot, so for them it is held open. Leaving the phone width puts back
 * the open state the desktop had. A layout effect, so a drawer never paints open first.
 */
export function usePhoneModuleMenu(
  isPhone: boolean,
  module: ModuleId | null,
  sidebarOpen: boolean,
  setSidebarOpen: (open: boolean) => void
) {
  const desktopOpen = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    if (isPhone) {
      if (desktopOpen.current === null) desktopOpen.current = sidebarOpen;
      setSidebarOpen(module !== null && PHONE_LIST_MODULES.includes(module));
    } else if (desktopOpen.current !== null) {
      setSidebarOpen(desktopOpen.current);
      desktopOpen.current = null;
    }
    // Only a change of width or module decides; the user's own taps in between stand.
  }, [isPhone, module]);
}
