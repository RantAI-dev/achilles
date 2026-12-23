// The keys of a list that is chosen from while the focus stays where the person types.
export interface ListKeys {
  count: number;
  marked: number;
  setMarked: (next: number) => void;
  take: (index: number) => void;
  close: () => void;
  /** Home and End go to the first and the last row, instead of moving the caret. */
  ends?: boolean;
}

export type KeyPress = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>;

/** True when the list used the key. */
export function listKey(event: KeyPress, { count, marked, setMarked, take, close, ends }: ListKeys): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key === 'Escape') {
    close();
    return true;
  }
  if (count === 0 || event.shiftKey) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    setMarked((marked + (event.key === 'ArrowDown' ? 1 : count - 1)) % count);
    return true;
  }
  if (ends && (event.key === 'Home' || event.key === 'End')) {
    setMarked(event.key === 'Home' ? 0 : count - 1);
    return true;
  }
  if (event.key !== 'Enter' && event.key !== 'Tab') return false;
  take(marked);
  return true;
}
