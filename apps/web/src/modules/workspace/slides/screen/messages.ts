// What a refusal is called, in words that say what to do.
import { useCallback, useEffect, useState } from 'react';
import type { Limited, Refused } from '../model/actions';
import type { Refusal } from '../text/bodyLimits';

const LONG = 'That text is too long for one box. Split it over more boxes.';

export const REFUSALS: Record<Limited | Refusal | 'undo', string> = {
  slides: 'This deck can take no more slides for now. Wait until your changes are saved, or delete some slides.',
  pages: 'This deck can take no more new slides. Put further slides in a new deck.',
  elements: 'This deck can take no more objects. Put further objects in a new deck.',
  pageElements: 'This slide can take no more objects for now. Wait until your changes are saved, or delete some.',
  cells: 'This deck can take no more table cells. Put further tables in a new deck.',
  images: 'This deck can take no more pictures. Put further pictures in a new deck.',
  blocks: 'This deck is too large for that change. Make a smaller change, or start a new deck.',
  bytes: 'This deck is too large for that change. Make a smaller change, or start a new deck.',
  table: 'This table can take no more rows or columns. Delete some to add more.',
  text: LONG,
  length: LONG,
  pieces: 'That changes too many differently formatted parts at once. Select less text and try again.',
  undo: 'That cannot be undone now, the deck would be over a limit. Delete something and try again.',
};

export const STEP_FAILED = { undo: 'This step could not be undone.', redo: 'This step could not be redone.' };

export const isRefused = (result: unknown): result is Refused => typeof result === 'object' && result !== null && 'refused' in result;

const SHOWN_MS = 6000;

/** One line that says something once and then goes away. */
export function useLine(): [string, (words: string) => void] {
  const [line, setLine] = useState({ words: '', at: 0 });
  useEffect(() => {
    if (!line.words) return;
    const gone = setTimeout(() => setLine((held) => ({ ...held, words: '' })), SHOWN_MS);
    return () => clearTimeout(gone);
  }, [line.at]);
  return [line.words, useCallback((words: string) => setLine((held) => ({ words, at: held.at + 1 })), [])];
}
