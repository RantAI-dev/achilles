// The `/word` being typed before the caret.
import type { Typed } from '../mentions/mentionAt';

const LOOK_BACK = 32;
// After a space or a line break, so a date, a path or an address opens nothing. A word may hold single
// spaces, but does not start with one.
const TYPED = /(?:^|\s)\/((?:[^\s/\ufffc](?:(?!\s\s)[^/\n\ufffc]){0,29})?)$/;

export function slashAt(before: string): Typed | null {
  const match = TYPED.exec(before.slice(Math.max(0, before.length - LOOK_BACK)));
  return match && { start: before.length - match[1].length - 1, query: match[1] };
}
