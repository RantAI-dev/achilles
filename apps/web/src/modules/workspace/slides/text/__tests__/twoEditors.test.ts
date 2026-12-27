// Two people type in one body at once, and each takes back only what they wrote.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { detachDom } from '../../../../../test/dom';
import { cursorAt } from '../../../docs/carets/positions';
import { seeded } from '../../model/__tests__/random';
import type { ParagraphData } from '../../model/__tests__/docOf';
import { MAX_UNITS, storedUnits } from '../bodyLimits';
import type { OpenText } from '../openText';
import { TEXT_ORIGIN } from '../textSteps';
import { allowed, benchOf, bodyIn, ctrl, deckOf, followPlaces, open, openDom, press, select, snapshot, stored, type, unchanged, type Bench } from './bench';

beforeAll(openDom);
afterAll(detachDom);

interface Person { bench: Bench; text: OpenText; waiting: Uint8Array[] }

function people(body: ParagraphData[] = [{ attrs: { list: 'number' }, content: ['one two'] }, { content: ['three'] }]): [Person, Person] {
  const start = benchOf(deckOf(body)).doc;
  return [1, 2].map((id) => {
    const bench = benchOf(start);
    bench.doc.clientID = id;
    const text = open(bench);
    const person: Person = { bench, text, waiting: [] };
    bench.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'server') person.waiting.push(update);
    });
    return person;
  }) as [Person, Person];
}

/** What `from` wrote reaches the other, and the body is allowed after every update. */
function send(from: Person, to: Person, count = Infinity): void {
  for (const update of from.waiting.splice(0, count)) {
    Y.applyUpdate(to.bench.doc, update, 'server');
    expect(allowed(bodyIn(to.bench.doc))).toBe(true);
  }
}

function act({ text: { editor, commands } }: Person, random: () => bigint): void {
  const below = (count: number) => Number(random() % BigInt(count));
  const at = below(editor.state.doc.childCount);
  const size = editor.state.doc.child(at).content.size;
  const from = below(size + 1);
  select(editor, at, from, from + below(Math.min(size - from, 7) + 1));
  const does = [
    () => type(editor, 'xy '.slice(0, 1 + below(3))),
    () => void press(editor, 'Enter'),
    () => void (press(editor, 'Backspace') || (editor.state.selection.empty ? null : editor.commands.deleteSelection())),
    () => void commands.toggle((['bold', 'underline'] as const)[below(2)]),
    () => void commands.setList((['bullet', 'number'] as const)[below(2)]),
    () => void commands.setStart(1 + below(5)),
    () => void commands.moveLevel(below(2) ? 1 : -1),
    () => void commands.setLink({ page: 'l' }),
    () => void ctrl(editor, 'z'),
    () => void ctrl(editor, 'z', true),
  ];
  does[below(does.length)]();
}

test.each([1, 2, 3, 4])('no change of one person takes a full body past its limit (%i)', (seed) => {
  const random = seeded(seed);
  const [a] = people([{ content: ['x'.repeat(MAX_UNITS - 12)] }, { content: ['a', { el: 'hardBreak' }, 'b', { el: 'slideNumber' }] }, { content: ['c'] }, {}]);
  const body = bodyIn(a.bench.doc);
  for (let round = 0; round < 150; round += 1) {
    const { view } = a.text.editor;
    view.dispatch(view.state.tr.insertText('x'.repeat(MAX_UNITS - storedUnits(body)), 1));
    act(a, random);
    expect(allowed(body)).toBe(true);
  }
});

describe('two people in one body', () => {
  test.each([1, 2, 3, 4, 5, 6, 7, 8])('read the same after any changes and undo (%i)', (seed) => {
    const random = seeded(seed);
    const [a, b] = people();
    for (let round = 0; round < 60; round += 1) {
      const [who, other] = random() % 2n ? [a, b] : [b, a];
      act(who, random);
      expect(allowed(bodyIn(who.bench.doc))).toBe(true);
      if (random() % 3n === 0n) send(who, other, 1 + Number(random() % 3n));
      if (random() % 5n === 0n) send(other, who);
    }
    // What arrived can make an editor write, so it goes round until nobody has more.
    for (let turn = 0; turn < 10 && a.waiting.length + b.waiting.length > 0; turn += 1) {
      send(a, b);
      send(b, a);
    }
    expect([a.waiting.length, b.waiting.length]).toEqual([0, 0]);
    expect(stored(bodyIn(a.bench.doc))).toEqual(stored(bodyIn(b.bench.doc)));
    expect(a.text.editor.getJSON()).toEqual(b.text.editor.getJSON());
    expect(a.text.editor.getJSON()).toEqual(open(benchOf(a.bench.doc)).editor.getJSON());
  });

  test.each([1, 2, 3, 4, 5, 6])('read the same when both format many pieces, clear marks and undo (%i)', (seed) => {
    const random = seeded(seed);
    const below = (count: number) => Number(random() % BigInt(count));
    const [a, b] = people([{ content: Array.from({ length: 30 }, (_, i) => ['ab', i % 2 ? { bold: {} } : {}]) }]);
    let cleared = 0;
    const places = [a, b].map(({ bench }) => followPlaces(bench.doc));
    for (const { bench } of [a, b]) {
      bench.doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === TEXT_ORIGIN && Y.decodeUpdate(update).structs.length === 0) cleared += 1;
      });
    }
    for (let round = 0; round < 30; round += 1) {
      const [who, other] = below(2) ? [a, b] : [b, a];
      const { editor, commands } = who.text;
      const from = below(30);
      select(editor, 0, from, from + 1 + below(30));
      const does = [
        () => void commands.toggle((['bold', 'italic', 'underline'] as const)[below(3)]),
        () => void commands.setSize(1000 + 100 * below(3)),
        () => void commands.clearFormatting(),
        () => type(editor, 'x'),
        () => void ctrl(editor, 'z'),
        () => void ctrl(editor, 'z', true),
      ];
      does[[0, 0, 0, 1, 1, 2, 3, 4, 4, 5][below(10)]]();
      if (below(3) === 0) send(who, other, 1 + below(3));
      if (below(5) === 0) send(other, who);
    }
    for (let turn = 0; turn < 10 && a.waiting.length + b.waiting.length > 0; turn += 1) {
      send(a, b);
      send(b, a);
    }
    expect(Math.max(...places.flat())).toBeLessThanOrEqual(500);
    expect([cleared > 0, a.waiting.length, b.waiting.length]).toEqual([true, 0, 0]);
    expect(stored(bodyIn(a.bench.doc))).toEqual(stored(bodyIn(b.bench.doc)));
    expect(a.text.editor.getJSON()).toEqual(b.text.editor.getJSON());
    expect(a.text.editor.getJSON()).toEqual(open(benchOf(a.bench.doc)).editor.getJSON());
  });

  test('undo leaves what the other wrote', () => {
    const [a, b] = people();
    select(a.text.editor, 1, 5);
    select(b.text.editor, 1, 0);
    type(a.text.editor, ' four');
    send(a, b);
    type(b.text.editor, 'two ');
    send(b, a);
    ctrl(a.text.editor, 'z');
    send(a, b);
    for (const { bench } of [a, b]) expect(stored(bodyIn(bench.doc))[1].runs).toEqual([['two three', {}]]);
  });

  test('what the other writes is never written again, and keeps the caret at its letter', () => {
    const [a, b] = people();
    select(b.text.editor, 1, 2);
    const before = cursorAt(b.text.editor.state);
    select(a.text.editor, 1, 0);
    type(a.text.editor, 'xx');
    send(a, b);
    const after = snapshot(b.bench.doc);
    expect([b.waiting.length, unchanged(a.bench.doc, after)]).toEqual([0, true]);
    expect(b.text.editor.state.selection.$from.parent.textContent).toBe('xxthree');
    expect(b.text.editor.state.selection.$from.parentOffset).toBe(4);
    expect(cursorAt(b.text.editor.state)).toEqual(before);
  });
});
