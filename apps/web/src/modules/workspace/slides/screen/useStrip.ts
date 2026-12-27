// The strip over the deck's live list, and what a screen reader hears when that list changes.
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { SlideEntry } from '../model/deckModel';
import { choose, follow, orderWords, press, type Strip } from './strip';

export function useStrip(slides: readonly SlideEntry[], memory: RefObject<Strip>, announce: (words: string) => void) {
  const order = useMemo(() => slides.map((slide) => slide.id), [slides]);
  const [held, setHeld] = useState(() => memory.current);
  const strip = follow(held, order);
  if (strip !== held) setHeld(strip);

  const known = useRef(order);
  useEffect(() => {
    memory.current = strip;
    const words = orderWords(known.current, order);
    known.current = order;
    if (words) announce(words);
  });

  return {
    strip,
    pressSlide: useCallback((id: string, mods: { shift?: boolean; toggle?: boolean } = {}) => setHeld((now) => press(follow(now, order), id, mods)), [order]),
    /** `list` is the list after the change that made or brought the slides. */
    chooseSlides: useCallback((ids: readonly string[], list: readonly string[]) => setHeld((now) => choose(now, ids, list)), []),
  };
}
