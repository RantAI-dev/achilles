// An undone step chooses the table it changed again. Its cells are not chosen with it, and no text
// opens: only a step of a text does that, as everywhere.
import { useRef, useState } from 'react';
import type { Page } from '../../deck';
import type { DeckModel } from '../../model/deckModel';
import { tableOn } from './useChoice';

interface Ground {
  model: DeckModel;
  page: Page | null;
  select: (ids: readonly string[]) => void;
}

export function useTableSteps({ model, page, select }: Ground, chosen: string | undefined) {
  /** The tables this person has had in hand, and the slide of each. */
  const held = useRef(new Map<string, string>());
  if (page && chosen) held.current.set(chosen, page.id);
  const [back, setBack] = useState<{ page: string; table: string } | null>(null);
  // The step may show another slide first.
  if (back && page?.id === back.page) {
    if (tableOn(page, back.table)) select([back.table]);
    setBack(null);
  }

  /** Called before a step; what it gives back is called after it. */
  return () => {
    const read = () => [...held.current].map(([table, on]) => ({ page: on, table, as: JSON.stringify(tableOn(model.page(on), table)) }));
    const before = read();
    return () => {
      const changed = read().find((now, at) => now.as !== undefined && now.as !== before[at].as);
      if (changed) setBack(changed);
    };
  };
}
