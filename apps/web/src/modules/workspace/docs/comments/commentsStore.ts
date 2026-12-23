// What the person is doing with the comments of one open document. It outlives the panel and the
// editor, so typed text survives a closed sheet, a read and a restore.
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { DocSession } from '../../../../lib/docSync/types';

export type ChosenFrom = 'text' | 'rail' | 'place';

export interface CommentsState {
  tab: 'open' | 'resolved';
  selected: { id: string; from: ChosenFrom } | null;
  /** Threads the server no longer has, so that text typed into one is not thrown away with it. */
  gone: ReadonlySet<string>;
  /** What happened to the last thing the person tried. */
  notice: string | null;
  setTab(tab: 'open' | 'resolved'): void;
  select(id: string | null, from?: ChosenFrom): void;
  markGone(id: string): void;
  say(notice: string | null): void;
}

export type CommentsStore = StoreApi<CommentsState>;

const stores = new WeakMap<DocSession, CommentsStore>();

export function commentsStore(session: DocSession): CommentsStore {
  let store = stores.get(session);
  if (!store) {
    store = createStore<CommentsState>((set) => ({
      tab: 'open',
      selected: null,
      gone: new Set(),
      notice: null,
      setTab: (tab) => set({ tab }),
      select: (id, from = 'rail') =>
        // Only open threads are underlined, so one chosen in the text is on that tab.
        set({ selected: id === null ? null : { id, from }, ...(from === 'text' && id !== null ? { tab: 'open' } : {}) }),
      markGone: (id) => set((state) => ({ gone: new Set([...state.gone, id]) })),
      say: (notice) => set({ notice }),
    }));
    stores.set(session, store);
  }
  return store;
}
