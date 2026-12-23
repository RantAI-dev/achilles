// The `@name` being typed before the caret, in a field and in the text alike.

const LOOK_BACK = 42;
// After a space or a bracket, so an address is no mention. A name may hold single spaces.
const TYPED = /(?:^|[\s([{'"“])@((?:[^\s@\ufffc](?:(?!\s\s)[^@\n\ufffc]){0,39})?)$/;

export interface Typed {
  /** Where the `@` stands in `before`. */
  start: number;
  query: string;
}

export function mentionAt(before: string): Typed | null {
  const from = Math.max(0, before.length - LOOK_BACK);
  const match = TYPED.exec(before.slice(from));
  if (!match) return null;
  const query = match[1];
  return { start: before.length - query.length - 1, query };
}

/** A name with a space that nobody has is just text, so the list gets out of the way. */
export const worthShowing = (query: string, found: number, loading: boolean) =>
  found > 0 || loading || !/\s/.test(query);
