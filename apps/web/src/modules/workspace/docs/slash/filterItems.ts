import type { SlashItem } from '../editor/parts';

/** The items whose label or a keyword holds the word; those that start with it come first. */
export function filterItems<Item extends Pick<SlashItem, 'label' | 'keywords'>>(
  items: readonly Item[],
  query: string,
): Item[] {
  const word = query.toLowerCase();
  const names = (item: Item) => [item.label, ...item.keywords].map((name) => name.toLowerCase());
  const starting = items.filter((item) => names(item).some((name) => name.startsWith(word)));
  const holding = items.filter((item) => !starting.includes(item) && names(item).some((name) => name.includes(word)));
  return [...starting, ...holding];
}
