// The awareness state of a caret: what this client sends, and the check of what another one sent.
import * as Y from 'yjs';

export interface CaretCursor {
  anchor: Y.RelativePosition;
  head: Y.RelativePosition;
}

/** A root type's name is a few letters. With the exact keys below it keeps a cursor far under 4096 bytes. */
const MAX_NAME = 64;

export const cursorState = ({ anchor, head }: CaretCursor) => ({
  cursor: { anchor: Y.relativePositionToJSON(anchor), head: Y.relativePositionToJSON(head) },
});

export const sameCursor = (a: CaretCursor, b: CaretCursor): boolean =>
  Y.compareRelativePositions(a.anchor, b.anchor) && Y.compareRelativePositions(a.head, b.head);

type Loose = Record<string, unknown>;

/** A plain object with no key but these. Another client may send anything, `__proto__` included. */
function shaped(value: unknown, keys: readonly string[]): value is Loose {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.keys(value).every((key) => keys.includes(key));
}

const own = (value: Loose, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const isId = (value: unknown): boolean =>
  shaped(value, ['client', 'clock']) && count(own(value, 'client')) && count(own(value, 'clock'));

function readPosition(value: unknown): Y.RelativePosition | null {
  if (!shaped(value, ['type', 'tname', 'item', 'assoc'])) return null;
  const type = own(value, 'type') ?? null;
  const tname = own(value, 'tname') ?? null;
  const item = own(value, 'item') ?? null;
  const assoc = own(value, 'assoc');
  if (type !== null && !isId(type)) return null;
  if (item !== null && !isId(item)) return null;
  if (tname !== null && (typeof tname !== 'string' || tname.length > MAX_NAME)) return null;
  // Yjs throws on a position that names nothing.
  if (type === null && tname === null && item === null) return null;
  // An editor's positions are bound to the character on the left (-1) or not (0). Yjs writes no other here.
  if (assoc !== -1 && assoc !== 0) return null;
  return Y.createRelativePositionFromJSON(value);
}

/** The cursor in the state of another client, or null: no caret. */
export function readCursor(state: unknown): CaretCursor | null {
  if (typeof state !== 'object' || state === null || !Object.hasOwn(state, 'cursor')) return null;
  const cursor = (state as Loose).cursor;
  if (!shaped(cursor, ['anchor', 'head'])) return null;
  const anchor = readPosition(own(cursor, 'anchor'));
  const head = readPosition(own(cursor, 'head'));
  return anchor && head ? { anchor, head } : null;
}
