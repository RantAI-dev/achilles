// From a thread to its slide and object. A place that is gone leaves the screen where it is.
import { useLayoutEffect, useState } from 'react';
import type { SlideThreadResponse } from '../../../../api/clients/docComments';
import type { Page } from '../deck';
import type { DeckReading } from '../model/deckModel';
import { ownOf } from './places';

interface Screen {
  model: DeckReading;
  page: Page | null;
  pressSlide: (id: string) => void;
  select: (ids: readonly string[]) => void;
  /** Closes an open text and puts down what was picked to draw. */
  close: () => void;
}

export function useGoToPlace({ model, page, pressSlide, select, close }: Screen) {
  const [wanted, setWanted] = useState<{ page: string; element: string | null } | null>(null);
  // Selected once its slide is the open one: the selection belongs to the slide that is shown. When
  // another is by then, the slide went or the person chose one, and the wish is over.
  useLayoutEffect(() => {
    if (!wanted) return;
    if (page?.id === wanted.page) select(wanted.element === null ? [] : [wanted.element]);
    setWanted(null);
  }, [wanted]);

  return ({ anchor }: Pick<SlideThreadResponse, 'anchor'>) => {
    const element = anchor.elementId ?? null;
    const there = model.slides().some((slide) => slide.id === anchor.pageId) ? model.page(anchor.pageId) : null;
    if (!there || (element !== null && !ownOf(there).some((each) => each.id === element))) return;
    close();
    pressSlide(anchor.pageId);
    setWanted({ page: anchor.pageId, element });
  };
}
