import { describe, expect, it } from 'bun:test';
import type { SlideElement } from '../../deck';
import { bodyName, dragOf, fitted, readPresence, type Presence } from '../presence';

const id = (n: number) => `${n}`.padStart(64, 'e');
const element = (n: number) => ({ id: id(n), frame: [0, 0, 100, 100], rot: 0, flipH: false, flipV: false }) as unknown as SlideElement;
const at = (frame: [number, number, number, number], rot = 0) => ({ frame, rot, flip: null });
const bytes = (state: unknown) => new TextEncoder().encode(JSON.stringify(state)).length;
const caret = (tname: string) => ({ body: 'e1', anchor: { tname, assoc: 0 }, head: { tname, assoc: 0 } });

describe('what is sent of a drag', () => {
  const own = Array.from({ length: 30 }, (_, n) => element(n));

  it('is one distance for a move and frames for a resize or a turn', () => {
    expect(dragOf(own, { [id(0)]: at([5, 7, 100, 100]), [id(1)]: at([5, 7, 100, 100]) })).toStrictEqual({ by: [5, 7] });
    expect(dragOf(own, { [id(0)]: at([0, 0, 200, 100]) })).toStrictEqual({ to: { [id(0)]: [0, 0, 200, 100, 0] } });
    expect(dragOf(own, { [id(0)]: at([0, 0, 100, 100], 60_000) })).toStrictEqual({ to: { [id(0)]: [0, 0, 100, 100, 60_000] } });
  });

  it('is left out with more than 20 boxes that change their size', () => {
    const sized = (count: number) => Object.fromEntries(own.slice(0, count).map((box) => [box.id, at([0, 0, 200, 100])]));
    expect(Object.keys((dragOf(own, sized(20)) as { to: object }).to)).toHaveLength(20);
    expect(dragOf(own, sized(21))).toBeUndefined();
  });
});

describe('the size of what is sent', () => {
  const sel = Array.from({ length: 500 }, (_, n) => id(n));
  const to = Object.fromEntries(sel.slice(0, 20).map((each) => [each, [12_192_000, 6_858_000, 12_192_000, 6_858_000, 21_599_999]] as const));

  it('names at most 50 of 500 selected boxes', () => {
    const state = fitted({ page: 's1', sel, drag: { by: [1, 1] } })!;
    expect([state.sel!.length, state.drag]).toStrictEqual([50, { by: [1, 1] }]);
  });

  it('leaves out the drag first, then the selection, then sends nothing', () => {
    const noDrag = fitted({ page: 's1', sel, drag: { to: to as never } })!;
    expect([noDrag.drag, noDrag.sel!.length]).toStrictEqual([undefined, 50]);
    const noSel = fitted({ page: 's1', sel, cursor: caret('a'.repeat(400)) })!;
    expect([noSel.sel, noSel.cursor !== undefined]).toStrictEqual([undefined, true]);
    expect(bytes(noSel)).toBeLessThanOrEqual(4096);
    expect(fitted({ page: 's1', cursor: caret('a'.repeat(2100)) })).toBeNull();
  });

  it('counts bytes, not characters', () => {
    // Under 4096 characters and over 4096 bytes.
    const state: Presence = { page: 's1', cursor: caret('é'.repeat(1100)) };
    expect(JSON.stringify(state).length).toBeLessThan(4096);
    expect(fitted(state)).toBeNull();
  });
});

describe('what another client sent', () => {
  it('is taken whole when it is right', () => {
    const state: Presence = { page: 's1', sel: ['e1'], drag: { to: { e1: [1, 2, 3, 4, 5] } }, cursor: caret('body') };
    expect(readPresence(state)).toStrictEqual(state);
    // Plain objects also for a position inside a type: the text editor takes no other.
    const place = { type: { client: 1, clock: 2 }, assoc: 0 };
    const inside: Presence = { page: 's1', cursor: { body: 'e1', anchor: place, head: place } };
    expect(readPresence(inside)).toStrictEqual(inside);
    expect(readPresence({ page: 's1', drag: { by: [-3, 4] } })).toStrictEqual({ page: 's1', drag: { by: [-3, 4] } });
    expect(bodyName({ page: 's1', element: 'e1', cell: 'r1:c1:n1' })).toBe('e1/r1:c1:n1');
    expect(readPresence({ page: 's1', cursor: { ...caret('b'), body: 'e1/r1:c1:n1' } })?.cursor?.body).toBe('e1/r1:c1:n1');
  });

  it('keeps the parts that are right and leaves out the others', () => {
    for (const nothing of [null, undefined, 7, 'x', [], {}, { page: 5 }, { page: 'a b' }, { page: 'x'.repeat(65) }]) {
      expect(readPresence(nothing)).toBeNull();
    }
    const wrong = [
      { sel: 'e1' },
      { drag: 'far' },
      { drag: { by: [1, Number.NaN] } },
      { drag: { by: [1] } },
      { drag: { to: { e1: [1, 2, 3, 4] } } },
      { drag: { to: { 'a b': [1, 2, 3, 4, 5] } } },
      { drag: { to: null } },
      { cursor: { body: 'e1' } },
      { cursor: { ...caret('b'), body: 'a/b/c' } },
      { cursor: { body: 'e1', anchor: { evil: 1 }, head: { evil: 1 } } },
    ];
    for (const part of wrong) expect(readPresence({ page: 's1', ...part })).toStrictEqual({ page: 's1' });
    expect(readPresence({ page: 's1', sel: ['e1', 5, 'a b', 'e2'] })).toStrictEqual({ page: 's1', sel: ['e1', 'e2'] });
    expect(readPresence({ page: 's1', sel: Array.from({ length: 80 }, (_, n) => `e${n}`) })!.sel).toHaveLength(50);
  });
});
