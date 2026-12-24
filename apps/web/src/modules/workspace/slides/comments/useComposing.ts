// The form of a new comment belongs to the place it was asked for at.
import { useEffect } from 'react';
import { useStore } from 'zustand';
import type { Page } from '../deck';
import type { DeckReading } from '../model/deckModel';
import { draftAt, lostAt, nameAt } from './places';
import type { SlideCommentsStore } from './slideThreads';

/**
 * The form to show over the open slide, if any: the one asked for there, or one whose place is gone,
 * which stays where the person is so that its words are not lost from sight.
 */
export function useComposing(store: SlideCommentsStore, model: DeckReading, page: Page | null) {
  const composing = useStore(store, (state) => state.composer);
  const at = composing && model.page(composing.pageId);
  const lost = composing !== null && lostAt(at!, composing.elementId);
  const form = composing && (lost || composing.pageId === page?.id) ? composing : null;

  // One that was left without a word is closed.
  const open = page?.id;
  useEffect(() => {
    const { composer, drafts, compose } = store.getState();
    if (!composer || !open || composer.pageId === open) return;
    if (!drafts[draftAt(composer)]?.text.trim() && !lostAt(model.page(composer.pageId), composer.elementId)) compose(null);
  }, [open, store, model]);

  return { form, lost, where: composing ? nameAt(at!, composing.elementId) : '' };
}
