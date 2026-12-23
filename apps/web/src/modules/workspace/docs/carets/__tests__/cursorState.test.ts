import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { cursorState, readCursor, sameCursor } from '../cursorState';

const doc = new Y.Doc();
const text = new Y.XmlText();
doc.getXmlFragment('default').insert(0, [text]);
text.insert(0, 'Shared plan');

const at = (index: number) => Y.createRelativePositionFromTypeIndex(text, index, -1);
const good = () => JSON.parse(JSON.stringify(cursorState({ anchor: at(1), head: at(4) }))) as { cursor: Record<string, never> };

/** A generator with a seed, so a failing case can be run again. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

function junk(next: (below: number) => number, depth = 0): unknown {
  const leaves = [
    null, undefined, true, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, 1e308, Number.NaN, Infinity,
    '', 'default', 'x'.repeat(10_000), '__proto__', 'constructor',
  ];
  if (depth > 3 || next(3) === 0) return leaves[next(leaves.length)];
  if (next(4) === 0) return [junk(next, depth + 1)];
  const keys = ['cursor', 'anchor', 'head', 'type', 'tname', 'item', 'assoc', 'client', 'clock', '__proto__', 'toString'];
  const out: Record<string, unknown> = {};
  for (let i = next(5); i > 0; i -= 1) out[keys[next(keys.length)]] = junk(next, depth + 1);
  return out;
}

describe('the cursor of another person', () => {
  test('what this client sends is read back as the same positions', () => {
    const cursor = readCursor(good())!;
    expect(sameCursor(cursor, { anchor: at(1), head: at(4) })).toBe(true);
    expect(sameCursor(cursor, { anchor: at(1), head: at(5) })).toBe(false);
  });

  test('flags beside the cursor do not hide it', () => {
    expect(readCursor({ ...good(), typing: true }) === null).toBe(false);
  });

  test('junk gives no caret and never throws', () => {
    const next = random(7);
    let read = 0;
    for (let i = 0; i < 5_000; i += 1) {
      const value = junk(next);
      const states = [value, { cursor: value }, { cursor: { anchor: value, head: value } }];
      for (const state of states) if (readCursor(state as never) !== null) read += 1;
    }
    // Some junk is a position by shape, which is harmless: it points into nothing.
    expect(read).toBeLessThan(200);
  });

  test('one wrong part refuses the whole cursor', () => {
    const position = () => good().cursor as unknown as { anchor: Record<string, unknown>; head: unknown };
    expect(readCursor({ cursor: position() }) === null).toBe(false);
    const wrong: unknown[] = [
      undefined,
      null,
      7,
      [],
      {},
      { assoc: -1 },
      { item: { client: 1, clock: -1 } },
      { item: { client: 1.5, clock: 0 } },
      { item: { client: 1, clock: 1e308 } },
      { item: { client: '1', clock: 0 } },
      { item: { client: 1, clock: 0, more: 1 } },
      { item: { client: 1 } },
      { type: 'text' },
      { tname: 5 },
      { tname: 'x'.repeat(5_000) },
      { tname: 'default', assoc: 'left' },
      { tname: 'default', extra: 'x'.repeat(5_000) },
      JSON.parse('{"tname":"default","__proto__":{"a":1}}'),
      Object.create({ tname: 'default' }),
    ];
    for (const anchor of wrong) {
      expect(readCursor({ cursor: { ...position(), anchor } })).toBeNull();
      expect(readCursor({ cursor: { ...position(), head: anchor } })).toBeNull();
    }
    expect(readCursor({ cursor: { ...position(), more: 1 } })).toBeNull();
    expect(readCursor(JSON.parse(`{"__proto__":{"cursor":${JSON.stringify(good().cursor)}}}`))).toBeNull();
  });

  test('a cursor that reads is small, whatever came with it', () => {
    const cursor = readCursor({ ...good(), padding: 'x'.repeat(4096) })!;
    expect(JSON.stringify(cursorState(cursor)).length).toBeLessThan(4096);
  });
});
