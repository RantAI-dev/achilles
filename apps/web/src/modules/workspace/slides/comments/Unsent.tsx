// New comments that were written and not sent, whose form is not on screen: so that nobody forgets them.
import { useStore } from 'zustand';
import type { DeckReading } from '../model/deckModel';
import { draftAt, nameAt, type SlideAnchor } from './places';
import type { SlideCommentsStore } from './slideThreads';

interface Props {
  store: SlideCommentsStore;
  model: DeckReading;
  /** The draft whose form is on screen. */
  onScreen: string | null;
  onResume: (anchor: SlideAnchor) => void;
}

export function Unsent({ store, model, onScreen, onResume }: Props) {
  const drafts = useStore(store, (state) => state.drafts);
  const entries = Object.entries(drafts).flatMap(([key, draft]) => {
    const anchor = draft.anchor as SlideAnchor | undefined;
    return anchor && key === draftAt(anchor) && key !== onScreen && draft.text.trim() ? [{ key, anchor, words: draft.text.trim() }] : [];
  });
  if (entries.length === 0) return null;
  return (
    <ul aria-label="Comments not sent" className="m-0 flex list-none flex-col gap-1 p-0">
      {entries.map(({ key, anchor, words }) => (
        <li key={key}>
          <button
            type="button"
            data-unsent=""
            onClick={() => onResume(anchor)}
            className="w-full rounded-md border border-dashed border-border px-3 py-2 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="block font-medium">Not sent: {nameAt(model.page(anchor.pageId), anchor.elementId)}</span>
            <span className="line-clamp-1 text-muted-foreground">{words}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
