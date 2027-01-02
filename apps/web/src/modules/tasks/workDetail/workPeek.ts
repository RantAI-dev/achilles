import { createContext, useContext, useSyncExternalStore } from 'react';

/** How a work item opens from My work, as in Notion: a panel beside the list, a dialog, or a page. */
export type PeekMode = 'side' | 'center' | 'page';
export const PEEK_MODES: PeekMode[] = ['side', 'center', 'page'];

const KEY = 'achilles.work.peek';
const listeners = new Set<() => void>();

const read = (): PeekMode => {
  try {
    const saved = localStorage.getItem(KEY);
    return PEEK_MODES.includes(saved as PeekMode) ? (saved as PeekMode) : 'side';
  } catch {
    return 'side';
  }
};

let mode: PeekMode = read();
let switchedAt = -Infinity;

/** When the viewer last changed the mode; the open item's panel mounts again then and carries its drafts over. */
export const peekSwitchedAt = () => switchedAt;

export const setPeekMode = (next: PeekMode) => {
  if (next !== mode) switchedAt = Date.now();
  mode = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Private mode: the choice lasts for this visit only.
  }
  listeners.forEach((fn) => fn());
};

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** The viewer's choice, shared by the ⋯ menu and the shell. */
export const usePeekMode = () => useSyncExternalStore(subscribe, () => mode, () => mode);

/** What the details panel follows. A null mode keeps the panel over the list, for pages without the choice. */
export const WorkPeekContext = createContext<{ mode: PeekMode | null; back: string }>({ mode: null, back: 'Work' });
export const useWorkPeek = () => useContext(WorkPeekContext);

/** The list next to an open item: beside a side peek on wide screens, under a center peek, gone behind a page. */
export const mainHiddenClass = (mode: PeekMode | null, open: boolean) =>
  !open ? '' : mode === 'page' ? ' hidden' : mode === 'center' ? '' : ' max-xl:hidden';
