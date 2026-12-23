// What the person is doing with the comments of one open document. It outlives the panel and the
// editor, so typed text survives a closed sheet, a read and a restore.
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import type { DocSession } from '../../../../lib/docSync/types';
import type { AnchorDraft } from './anchors';

export type ChosenFrom = 'text' | 'rail' | 'place';

/** Somebody a comment names, as picked from the list. */
export interface Named {
  id: string;
  displayName: string;
}

/** Text a person is writing, kept until it is sent or given up. */
export interface Draft {
  text: string;
  mentions: readonly Named[];
  /** The key of the last send, used again while the request stays the same. */
  sent: { request: string; key: string } | null;
  sending: boolean;
  error: string | null;
  /** For a reply: the thread as it was, to show it should it be deleted meanwhile. */
  thread?: CommentThreadResponse;
}

export const NO_DRAFT: Draft = { text: '', mentions: [], sent: null, sending: false, error: null };

export const NEW_DRAFT = 'new';
export const replyDraft = (threadId: string) => `reply:${threadId}`;
export const editDraft = (commentId: string) => `edit:${commentId}`;

export interface CommentsState {
  tab: 'open' | 'resolved';
  selected: { id: string; from: ChosenFrom } | null;
  /** The new comment being written, on the text chosen for it. */
  composer: AnchorDraft | null;
  drafts: Readonly<Record<string, Draft>>;
  /** Threads the server no longer has, so that text typed into one is not thrown away with it. */
  gone: ReadonlySet<string>;
  /** What happened to the last thing the person tried. */
  notice: string | null;
  setTab(tab: 'open' | 'resolved'): void;
  select(id: string | null, from?: ChosenFrom): void;
  compose(anchor: AnchorDraft | null): void;
  write(key: string, change: Partial<Draft>): void;
  discard(key: string): void;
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
      composer: null,
      drafts: {},
      gone: new Set(),
      notice: null,
      setTab: (tab) => set({ tab }),
      select: (id, from = 'rail') =>
        // Only open threads are underlined, so one chosen in the text is on that tab.
        set({ selected: id === null ? null : { id, from }, ...(from === 'text' && id !== null ? { tab: 'open' } : {}) }),
      compose: (composer) => set({ composer }),
      write: (key, change) =>
        set((state) => ({ drafts: { ...state.drafts, [key]: { ...NO_DRAFT, ...state.drafts[key], ...change } } })),
      discard: (key) =>
        set((state) => {
          const { [key]: _, ...drafts } = state.drafts;
          return { drafts };
        }),
      markGone: (id) => set((state) => ({ gone: new Set([...state.gone, id]) })),
      say: (notice) => set({ notice }),
    }));
    stores.set(session, store);
  }
  return store;
}
