import { createContext, useContext } from 'react';

/**
 * The element in the module area where the expanded call view portals (AchillesShell's
 * `data-call-stage-host`). Null when there is none, such as the docs viewer; the view then
 * fills the window instead.
 */
export const CallStageHostContext = createContext<HTMLElement | null>(null);

export function useCallStageHost(): HTMLElement | null {
  return useContext(CallStageHostContext);
}
