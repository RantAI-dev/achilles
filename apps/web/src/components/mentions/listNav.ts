// Shared keyboard navigation and option-id helpers for mention pickers.
import { useEffect, useState } from 'react';

export interface ListKeys {
  count: number;
  marked: number;
  setMarked: (next: number) => void;
  take: (index: number) => void;
  close: () => void;
  ends?: boolean;
}

export type KeyPress = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>;

/** True when the list consumed the key. */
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

export const optionId = (listId: string, index: number) => `${listId}-${index}`;

export function useMarked(query: string | null, count: number) {
  const [marked, setMarked] = useState(0);
  useEffect(() => setMarked(0), [query]);
  return { marked: Math.min(marked, Math.max(0, count - 1)), setMarked };
}

export function useShowOption(listId: string, marked: number, placed: boolean) {
  useEffect(() => {
    if (placed) document.getElementById(optionId(listId, marked))?.scrollIntoView?.({ block: 'nearest' });
  }, [listId, marked, placed]);
}
