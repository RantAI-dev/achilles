import { createContext, useContext } from 'react';

/**
 * Where menus and popovers portal to. A fullscreen element provides itself here, because the
 * browser draws only the fullscreen element's subtree: a popup portalled to <body> would be hidden.
 * Null means <body>.
 */
export const PortalContainerContext = createContext<HTMLElement | null>(null);

export function usePortalContainer(): HTMLElement | null {
  return useContext(PortalContainerContext);
}
