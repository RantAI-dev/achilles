// Format marks that say nothing are cleared away, in updates that hold nothing else.
import '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { seeded } from '../../model/__tests__/random';
import { followTextSteps } from '../textSteps';
import { benchOf, bodyIn, ctrl, deckOf, followPlaces, fromOther, open, openDom, select, stored, type, type Bench } from './bench';

beforeAll(openDom);

const HANDFUL = 5;
type Runs = [string, Record<string, unknown>][];
/** Every second piece is bold. */
const pieces = (count: number): Runs => Array.from({ length: count }, (_, i) => ['ab', i % 2 ? { bold: {} } : {}]);
const textIn = (doc: Y.Doc) => (bodyIn(doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;

/** Marks that end and begin again between two letters, as formatting piece by piece leaves them. */
const doubled = (count: number) => (doc: Y.Doc) =>
  textIn(doc).applyDelta(Array.from({ length: count }, () => ({ retain: 2, attributes: { italic: {} } })));

/** What each update of this person writes: new items, and items deleted. */
function follow({ doc, undo }: Bench) {
  const wrote: { made: number; gone: number }[] = [];
  followTextSteps(undo, () => {});
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'server') return;
    const { structs, ds } = Y.decodeUpdate(update);
    wrote.push({ made: structs.length, gone: [...ds.clients.values()].flat().reduce((sum, { len }) => sum + len, 0) });
  });
  return wrote;
}
function opened(count = 400, before: (doc: Y.Doc) => void = () => {}) {
  const bench = benchOf(deckOf([{ content: pieces(count) }]));
  // Made in this document itself: Yjs clears a part of what arrives.
  bench.doc.transact(() => before(bench.doc), 'server');
  const wrote = follow(bench);
  const carets: unknown[] = [];
  const refused: string[] = [];
  const text = open(bench, undefined, { onCaret: (caret) => void carets.push(caret), onRefused: (why) => void refused.push(why) });
  return { bench, wrote, carets, refused, ...text, looks: () => stored(bodyIn(bench.doc)) };
}

describe('marks that say nothing', () => {
  test('are gone before the next letter, and no update holds them and a change', () => {
    const { editor, wrote, commands, looks, refused } = opened();
    editor.commands.selectAll();
    commands.toggle('italic');
    const italic = looks();
    const [change, ...tidied] = wrote.splice(0);
    expect([change.gone <= HANDFUL, tidied.length > 0, tidied.every(({ made, gone }) => made === 0 && gone <= 1_000)]).toEqual([true, true, true]);
    expect(italic[0].runs).toEqual(pieces(400).map(([word, marks]) => [word, { ...marks, italic: {} }]));
    select(editor, 0, 3);
    type(editor, 'x');
    expect(wrote.map(({ gone }) => gone <= HANDFUL)).toEqual([true]);
    expect(refused).toEqual([]);
  });

  test('are no step for undo, and undo and redo bring the same text and marks', () => {
    const { editor, commands, looks, bench: { undo } } = opened();
    const seen = [looks()];
    for (const name of ['bold', 'italic'] as const) {
      editor.commands.selectAll();
      commands.toggle(name);
      seen.push(looks());
    }
    expect(undo.undoStack.length).toBe(2);
    for (const [key, at] of [['z', 1], ['z', 0], ['y', 1], ['z', 0], ['y', 1], ['y', 2], ['z', 1]] as const) {
      ctrl(editor, key);
      expect([key, at, Bun.deepEquals(looks(), seen[at])]).toEqual([key, at, true]);
    }
    expect([undo.undoStack.length, undo.redoStack.length]).toEqual([1, 1]);
  });

  test.each([1, 2, 3, 4, 5, 6])('take nothing with them that an undo has to bring back (%i)', (seed) => {
    const random = seeded(seed);
    const below = (count: number) => Number(random() % BigInt(count));
    const { editor, commands, bench: { undo, doc } } = opened(20);
    // The shared document can hold two pieces with the same marks beside each other; the editor shows one.
    const shown = () => JSON.stringify(open(benchOf(doc)).editor.getJSON());
    const past = [shown()];
    for (let round = 0; round < 40; round += 1) {
      const from = below(40);
      select(editor, 0, from, Math.min(40, from + 1 + below(20)));
      undo.stopCapturing();
      const depth = undo.undoStack.length;
      const does = [() => commands.toggle('bold'), () => commands.toggle('italic'), () => commands.setSize(1000 + 100 * below(3)), () => commands.clearFormatting()];
      if (below(3) === 0) {
        ctrl(editor, 'z');
        if (undo.undoStack.length < depth) past.pop();
      } else {
        does[below(does.length)]();
        if (undo.undoStack.length > depth) past.push(shown());
      }
      expect([round, shown() === past.at(-1)]).toEqual([round, true]);
    }
  });

  test('of an opened text go before the first change of this person, not at opening', () => {
    const { editor, wrote, looks, carets, close, bench: { undo } } = opened(400, doubled(400));
    const before = looks();
    editor.view.focus();
    select(editor, 0, 3);
    expect(wrote).toEqual([]);
    const told = carets.length;
    type(editor, 'x');
    expect(wrote.map(({ made, gone }) => [made > 0, gone > HANDFUL])).toEqual([[false, true], [true, false]]);
    expect([undo.undoStack.length, carets.length]).toEqual([1, told + 1]);
    ctrl(editor, 'z');
    expect(looks()).toEqual(before);
    close();
  });

  test('more than 1,000 go in several updates', () => {
    const { editor, wrote, looks } = opened(700, doubled(700));
    const before = looks()[0].runs;
    select(editor, 0, 1_400);
    type(editor, 'x');
    const typed = wrote.pop()!;
    expect([typed.gone <= HANDFUL, wrote.length > 1, wrote.every(({ made, gone }) => made === 0 && gone <= 1_000)]).toEqual([true, true, true]);
    expect(looks()[0].runs.slice(0, 699)).toEqual(before.slice(0, 699));
  });

  test('that came before a change are not written again by its undo', () => {
    const { editor, commands, looks, bench: { doc } } = opened(700, doubled(700));
    const places = followPlaces(doc);
    const before = looks();
    select(editor, 0, 3);
    type(editor, 'x');
    const typed = looks();
    ctrl(editor, 'z');
    // Pieces with the same marks may stand apart in one and not in the other.
    const letters = (all: ReturnType<typeof looks>) => (all[0].runs as Runs).flatMap(([word, marks]) => [...word].map((letter) => [letter, marks]));
    expect(letters(looks())).toEqual(letters(before));
    ctrl(editor, 'y');
    expect(letters(looks())).toEqual(letters(typed));
    select(editor, 0, 0, 800);
    commands.toggle('strike');
    for (const key of ['z', 'z', 'y', 'y']) ctrl(editor, key);
    expect([places.length > 7, Math.max(...places) > 300, Math.max(...places) <= 500]).toEqual([true, true, true]);
  });

  // Not any seed: where two people formatted the same letters, the marks that are left can differ.
  test.each([2, 3, 4, 5])('and marks of another person change no undo (%i)', (seed) => {
    const both = [true, false].map((tidies) => {
      const random = seeded(seed);
      const below = (count: number) => Number(random() % BigInt(count));
      const { editor, commands, bench: { undo, doc } } = opened(20, doubled(20));
      if (!tidies) editor.unregisterPlugin(['tidyBefore', 'tidyAfter']);
      const places = followPlaces(doc);
      const shown: string[] = [];
      for (let round = 0; round < 30; round += 1) {
        const [from, long, what, how] = [below(39), 1 + below(20), below(10), below(3)];
        select(editor, 0, from, Math.min(40, from + long));
        undo.stopCapturing();
        if (what < 2) fromOther(doc, what === 0 ? doubled(20) : (other) => textIn(other).format(from, 1, { bold: how ? {} : null }));
        else if (what < 5) ctrl(editor, 'z');
        else if (what < 6) ctrl(editor, 'y');
        else [() => commands.toggle('bold'), () => commands.setSize(1000 + 100 * how), () => commands.clearFormatting(), () => commands.toggle('italic')][what - 6]();
        shown.push(JSON.stringify(open(benchOf(doc)).editor.getJSON()));
      }
      expect(Math.max(...places)).toBeLessThanOrEqual(500);
      return shown;
    });
    expect(both[0]).toEqual(both[1]);
  });

  test('stay where this person may not write', () => {
    const { bench, wrote } = opened(20, doubled(20));
    open(bench, undefined, { editable: false }).commands.toggle('bold');
    fromOther(bench.doc, (doc) => textIn(doc).insert(0, 'x'));
    expect(wrote).toEqual([]);
  });

  test('leave the selection and what can be done again alone', () => {
    const { editor, commands, bench: { undo }, looks } = opened(50);
    editor.commands.selectAll();
    commands.toggle('italic');
    const { from, to } = editor.state.selection;
    const italic = looks();
    commands.toggle('bold');
    expect([editor.state.selection.from, editor.state.selection.to]).toEqual([from, to]);
    ctrl(editor, 'z');
    ctrl(editor, 'z');
    expect(undo.redoStack.length).toBe(2);
    ctrl(editor, 'y');
    expect(looks()).toEqual(italic);
  });

  test('go before a composition starts, and never while it runs', async () => {
    const { editor, wrote, bench } = opened(20, doubled(20));
    const send = (name: string) => editor.view.dom.dispatchEvent(new CompositionEvent(name, { bubbles: true, data: 'x' }));
    const clearing = () => wrote.filter(({ made }) => made === 0).length;
    select(editor, 0, 3);
    send('compositionstart');
    expect([editor.view.composing, clearing(), wrote.length]).toEqual([true, 1, 1]);
    bench.doc.transact(() => doubled(20)(bench.doc), 'server');
    bench.doc.transact(() => textIn(bench.doc).format(0, 40, { strike: {} }), 'server');
    type(editor, 'x');
    expect([editor.view.composing, clearing()]).toEqual([true, 1]);
    send('compositionend');
    await new Promise((done) => setTimeout(done, 60));
    type(editor, 'y');
    expect([editor.view.composing, wrote.at(-1)!.gone <= HANDFUL]).toEqual([false, true]);
  });
});
