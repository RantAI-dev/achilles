// One model for each document object the session gives; a restore or a reload brings a new one.
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import type { DocSession } from '../../../../lib/docSync/types';
import { createDeckModel } from '../model/createDeckModel';
import type { DeckModel } from '../model/deckModel';
import { followTextSteps, TEXT_ORIGIN, type TextStep } from '../text/textSteps';

export interface Deck {
  model: DeckModel;
  doc: Y.Doc;
  /** Tells one document from the next. */
  generation: number;
  /** Counts the changes of the deck and of its undo steps. */
  version(): number;
  subscribe(run: () => void): () => void;
  /** Who opens the text of an undone step. */
  onStep: (step: TextStep) => void;
}

export function useDeck(session: DocSession, doc: Y.Doc | null): Deck | null {
  const [held, setHeld] = useState<Deck | null>(null);
  const made = useRef(0);

  useLayoutEffect(() => {
    if (!doc) return;
    const model = createDeckModel(doc, { textOrigin: TEXT_ORIGIN });
    let version = 0;
    const listeners = new Set<() => void>();
    const changed = () => {
      version += 1;
      for (const run of listeners) run();
    };
    const deck: Deck = {
      model,
      doc,
      generation: ++made.current,
      version: () => version,
      subscribe(run) {
        listeners.add(run);
        return () => void listeners.delete(run);
      },
      onStep: () => {},
    };
    model.subscribe(changed);
    model.history.subscribe(changed);
    followTextSteps(model.history.manager, (step) => deck.onStep(step));

    // After the first sync, and each time nothing waits to be sent any more.
    let waiting = true;
    const sync = () => {
      const now = session.getSnapshot();
      if (now.doc !== doc) return;
      const synced = now.phase === 'live' && now.unsent === 0;
      if (synced && waiting) model.noteSynced();
      waiting = !synced;
    };
    sync();
    const off = session.subscribe(sync);
    setHeld(deck);
    return () => {
      off();
      listeners.clear();
      model.destroy();
    };
  }, [session, doc]);

  return doc ? held : null;
}

export const useDeckVersion = (deck: Deck) => useSyncExternalStore(deck.subscribe, deck.version);
