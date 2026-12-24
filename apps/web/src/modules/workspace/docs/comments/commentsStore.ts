// What a person is doing with the comments of one open document or deck. It outlives the panel and the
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
export interface Draft<Thread = CommentThreadResponse> {
  text: string;
  mentions: readonly Named[];
  /** The key of the last send, used again while the request stays the same. */
  sent: { request: string; key: string } | null;
  sending: boolean;
  error: string | null;
  /** For a reply: the thread as it was, to show it should it be deleted meanwhile. */
  thread?: Thread;
  /** For a new comment at a place: what it was written for. */
  anchor?: unknown;
}

export const NO_DRAFT: Draft<never> = { text: '', mentions: [], sent: null, sending: false, error: null };

export const NEW_DRAFT = 'new';
export const replyDraft = (threadId: string) => `reply:${threadId}`;
export const editDraft = (commentId: string) => `edit:${commentId}`;

/** `Anchor` is where a new comment goes: a range of text, a slide or an object. */
export interface CommentsState<Thread = CommentThreadResponse, Anchor = AnchorDraft> {
  /** What the comments are on, as a refusal calls it. */
  noun: 'document' | 'deck';
  tab: 'open' | 'resolved';
  selected: { id: string; from: ChosenFrom } | null;
  /** The new comment being written, on what was chosen for it. */
  composer: Anchor | null;
  drafts: Readonly<Record<string, Draft<Thread>>>;
  /** Threads the server no longer has, so that text typed into one is not thrown away with it. */
  gone: ReadonlySet<string>;
  /** What happened to the last thing the person tried. */
  notice: string | null;
  setTab(tab: 'open' | 'resolved'): void;
  select(id: string | null, from?: ChosenFrom): void;
  compose(anchor: Anchor | null): void;
  write(key: string, change: Partial<Draft<Thread>>): void;
  discard(key: string): void;
  markGone(id: string): void;
  say(notice: string | null): void;
}

export type CommentsStore<Thread = CommentThreadResponse, Anchor = AnchorDraft> = StoreApi<CommentsState<Thread, Anchor>>;

export function createCommentsStore<Thread, Anchor>(noun: 'document' | 'deck'): CommentsStore<Thread, Anchor> {
  return createStore<CommentsState<Thread, Anchor>>((set) => ({
    noun,
    tab: 'open',
    selected: null,
    composer: null,
    drafts: {},
    gone: new Set(),
    notice: null,
    setTab: (tab) => set({ tab }),
    select: (id, from = 'rail') =>
      // Only open threads are marked, so one chosen at its mark is on that tab.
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
}

const stores = new WeakMap<DocSession, CommentsStore>();

export function commentsStore(session: DocSession): CommentsStore {
  let store = stores.get(session);
  if (!store) {
    store = createCommentsStore('document');
    stores.set(session, store);
  }
  return store;
}
