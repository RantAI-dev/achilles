// What the panel and the marks show of the threads, worked out when the threads or the deck change.
// A key typed into a reply renders the screen again and must not walk every commented slide.
import { useMemo, useRef } from 'react';
import type { Page } from '../deck';
import { countsOf, inDeckOrder, spotsOf } from './places';

type Threads = Parameters<typeof spotsOf>[0];
type PageOf = (id: string) => Page | null;

/** The same list while it holds the same things. */
function useSameItems<Item>(items: readonly Item[]): readonly Item[] {
  const held = useRef(items);
  if (held.current !== items && (held.current.length !== items.length || held.current.some((item, at) => item !== items[at]))) held.current = items;
  return held.current;
}

/** `version` counts the changes of the deck. */
export function useOrdered<Thread extends Threads[number]>(threads: readonly Thread[], slides: readonly { id: string }[], pageOf: PageOf, version: number) {
  const same = useSameItems(threads);
  return useMemo(() => inDeckOrder(same, slides, pageOf), [same, slides, pageOf, version]);
}

export function useSpots(threads: Threads, slides: readonly { id: string }[], pageOf: PageOf, version: number) {
  const same = useSameItems(threads);
  return useMemo(() => {
    const spots = spotsOf(same, slides, pageOf);
    return { spots, counts: countsOf(spots) };
  }, [same, slides, pageOf, version]);
}
