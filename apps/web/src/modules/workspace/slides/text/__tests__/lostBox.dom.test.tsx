// The component around an open text: where it stands, how it closes, and what happens when its box
// is taken away.
import { act, fireEvent, render } from '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import { createRef } from 'react';
import * as Y from 'yjs';
import type { ShapeBox, TableBox } from '../../deck';
import type { BodyPlace } from '../../model/deckModel';
import type { DocData } from '../../model/__tests__/docOf';
import { Stage } from '../../stage/Stage';
import { onStraight, pageForEditing } from '../editing';
import { TextEditor, type TextEditorHandle, type TextEditorProps } from '../TextEditor';
import { BOX, benchOf, bodyIn, deckOf, editorIn, elementsOf, fromOther, openDom, snapshot, type, unchanged, words, type Bench } from './bench';

beforeAll(openDom);

const TABLE: BodyPlace = { page: 's', element: 't', cell: 'r:c:a' };
function withTable(): DocData {
  const deck = deckOf([{ content: ['ab'] }]);
  Object.assign((deck.pages.s as { elements: object }).elements, {
    t: {
      kind: 'table', pos: 'C', name: 'Costs', frame: [9525, 19050, 95250, 95250],
      rows: { r: { pos: 'V', size: 95_250 }, q: { pos: 'W', size: 190_500 } }, cols: { c: { pos: 'V', size: 285_750 } },
      cells: { 'r:c:a': { body: [{ content: ['first'] }] }, 'r:c:b': { body: [{ content: ['second'] }] } },
    },
  });
  return deck;
}

const typeMore = (root: HTMLElement) => act(() => type(editorIn(root), 'xy'));

function mounted(bench: Bench, place: BodyPlace = BOX, more: Partial<TextEditorProps> = {}) {
  const ref = createRef<TextEditorHandle>();
  const lost: (string | null)[] = [];
  const props: TextEditorProps = { model: bench.model, place, scale: 1, editable: true, at: 'end', onLost: (text) => void lost.push(text), ref, ...more };
  const shown = render(<TextEditor {...props} />);
  return {
    lost,
    handle: () => ref.current!,
    root: shown.container,
    box: () => shown.container.querySelector<HTMLElement>('[role="textbox"]'),
    again: (next: Partial<TextEditorProps>) => shown.rerender(<TextEditor {...props} {...next} />),
    unmount: shown.unmount,
  };
}

const other = (bench: Bench, change: (doc: Y.Doc) => void) => act(() => fromOther(bench.doc, change));

describe('a box that is taken away closes its text', () => {
  const cases: [string, BodyPlace, (doc: Y.Doc) => void][] = [
    ['the page', BOX, (doc) => (doc.getMap('pages').get('s') as Y.Map<unknown>).set('deleted', true)],
    ['the box', BOX, (doc) => elementsOf(doc).get('a')!.set('deleted', true)],
    ['the row', TABLE, (doc) => (elementsOf(doc).get('t')!.get('rows') as Y.Map<Y.Map<unknown>>).get('r')!.set('deleted', true)],
    ['the column', TABLE, (doc) => (elementsOf(doc).get('t')!.get('cols') as Y.Map<Y.Map<unknown>>).get('c')!.set('deleted', true)],
  ];
  test.each(cases)('%s', (_name, place, remove) => {
    const bench = benchOf(withTable());
    const { lost, root, handle, box, again } = mounted(bench, place);
    typeMore(root);
    let mine = 0;
    bench.doc.on('update', (_: Uint8Array, origin: unknown) => void (mine += origin === 'server' ? 0 : 1));
    other(bench, remove);
    expect([lost.length, lost[0]?.includes('xy'), box(), handle().state()]).toEqual([1, true, null, null]);
    // It comes back by an undo of the other person, and stays closed.
    other(bench, (doc) => {
      for (const map of [doc.getMap('pages').get('s') as Y.Map<unknown>, elementsOf(doc).get('a')!]) map.delete('deleted');
      for (const lines of ['rows', 'cols']) for (const line of (elementsOf(doc).get('t')!.get(lines) as Y.Map<Y.Map<unknown>>).values()) line.delete('deleted');
    });
    again({});
    expect([lost.length, box(), bench.calls, mine]).toEqual([1, null, [], 0]);
  });

  test.each([
    ['without words of this person', BOX, (bench) => other(bench, (doc) => elementsOf(doc).get('a')!.set('deleted', true))],
    ['with its document', BOX, (bench) => act(() => bench.doc.destroy())],
    ['before it opened', { page: 's', element: 'gone' }, () => {}],
  ] as [string, BodyPlace, (bench: Bench) => void][])('%s it says so', (_name, place, lose) => {
    const bench = benchOf(withTable());
    const { lost, box } = mounted(bench, place);
    lose(bench);
    expect([lost, box()]).toEqual([[null], null]);
  });

  test.each([
    ['a lesser role', (): Partial<TextEditorProps> => ({ editable: false })],
    ['another document', (): Partial<TextEditorProps> => ({ model: benchOf(withTable()).model })],
  ])('%s: nothing more is written', (_name, next) => {
    const bench = benchOf(deckOf([{ content: ['ab'] }], { fit: 'grow' }));
    const { lost, root, again, box } = mounted(bench);
    typeMore(root);
    const before = snapshot(bench.doc);
    again(next());
    expect([lost, box(), bench.calls]).toEqual([['abxy'], null, []]);
    expect(unchanged(bench.doc, before)).toBe(true);
  });

  test('closing by hand loses nothing', () => {
    const bench = benchOf(withTable());
    const { lost, root, unmount } = mounted(bench);
    typeMore(root);
    unmount();
    expect([lost, words(bodyIn(bench.doc))]).toEqual([[], ['abxy']]);
  });
});

describe('the text box', () => {
  test.each([
    ['its name', { name: 'Agenda' }, 'Agenda'],
    ['its placeholder', { ph: ['title', 0] }, 'Title'],
    ['its kind', {}, 'Text box'],
  ])('is named by %s, and has the focus', (_name, more, label) => {
    const { box } = mounted(benchOf(deckOf([{}], more)));
    expect([box()!.getAttribute('aria-label'), box()!.getAttribute('aria-multiline')]).toEqual([label, 'true']);
    expect(document.activeElement === box()).toBe(true);
  });

  test.each([true, false])('Escape asks to be closed once (editable: %p)', (editable) => {
    let asked = 0;
    const { box } = mounted(benchOf(deckOf()), BOX, { editable, onClose: () => void (asked += 1) });
    fireEvent.keyDown(box()!, { key: 'Escape' });
    expect(asked).toBe(1);
  });

  test('says when it holds what cannot be edited here', () => {
    const bench = benchOf(deckOf([{ content: ['ab'] }]));
    const { root, handle } = mounted(bench);
    expect(root.querySelector('[role="status"]') === null).toBe(true);
    other(bench, (doc) => (bodyIn(doc).get(0) as Y.XmlElement).setAttribute('later', '1'));
    expect(root.querySelector('[role="status"]')!.textContent).toContain('read-only');
    expect(handle().state()!.unknown).toBe(true);
  });

  test('tells the toolbar of each change, and does what it asks', () => {
    const bench = benchOf(deckOf([{ content: ['ab'] }]));
    const { handle } = mounted(bench);
    let told = 0;
    const stop = handle().subscribe(() => void (told += 1));
    act(() => void handle().commands!.setList('bullet'));
    expect([told > 0, handle().state()!.list]).toEqual([true, 'bullet']);
    stop();
  });
});

describe('where the text stands', () => {
  const turned = { frame: [952_500, 952_500, 1_905_000, 952_500], rot: 5_400_000, flip: 'v', vAlign: 'bottom', inset: [9525, 19_050, 0, 0] };

  test('a turned and mirrored box is straight around its middle while it is edited, and turns back after', () => {
    const bench = benchOf(deckOf([{ content: ['ab'] }], turned));
    const page = bench.model.page('s')!;
    const edited = pageForEditing(page, BOX);
    expect(edited.elements[0]).toMatchObject({ rot: 0, flipH: false, flipV: false, frame: turned.frame });
    expect(edited.elements[1]).toBe(page.elements[1]);
    expect(pageForEditing(page, BOX)).toBe(edited);
    expect(page.elements[0]).toMatchObject({ rot: 5_400_000, flipV: true });
    const { box } = mounted(bench);
    const column = box()!.closest<HTMLElement>('[data-text-body]')!;
    expect(column.style.padding).toBe('2px 0px 0px 1px');
    expect(column.style.justifyContent).toBe('flex-end');
    const { left, top, width, height, transform } = column.parentElement!.style;
    expect([left, top, width, height, transform]).toEqual(['100px', '100px', '200px', '100px', '']);
  });

  test('the stage draws that box without its words and without a prompt', () => {
    const bench = benchOf(deckOf([{ content: ['ab'] }], { ph: ['title', 0], frame: turned.frame }));
    const { container } = render(<Stage page={pageForEditing(bench.model.page('s')!, BOX)} scale={1} imageUrl={() => 'failed'} prompts />);
    expect(container.querySelector('[data-box="a"]')!.textContent).toBe('');
  });

  test('a click finds the same words in the straight box', () => {
    const box = (flipH: boolean, flipV: boolean, rot = 0) =>
      ({ kind: 'shape', geom: 'rect', adjust: null, frame: [0, 0, 200, 100], rot, flipH, flipV, text: {} }) as unknown as ShapeBox;
    const near = (point: readonly number[]) => point.map((value) => Math.round(value) + 0);
    expect(near(onStraight([10, 20], box(false, false)))).toEqual([10, 20]);
    expect(near(onStraight([10, 20], box(true, false)))).toEqual([10, 20]);
    expect(near(onStraight([10, 20], box(false, true)))).toEqual([190, 80]);
    // Turned right by a quarter, its top left corner is at the top right.
    expect(near(onStraight([150, -50], box(false, false, 5_400_000)))).toEqual([0, 0]);
  });

  test('a cell is edited over its place in the drawn table, beside the other text at its crossing', () => {
    const bench = benchOf(withTable());
    const page = pageForEditing(bench.model.page('s')!, TABLE);
    const table = page.elements.find(({ id }) => id === 't') as TableBox;
    expect(table.cells[0].bodies[0].paragraphs[0].runs[0]).toMatchObject({ text: 'first', style: { color: { alpha: 0 } } });
    const { container } = render(
      <Stage page={page} scale={1} imageUrl={() => 'failed'} layer={<TextEditor model={bench.model} place={TABLE} scale={1} editable at="end" />} />,
    );
    const box = container.querySelector<HTMLElement>('[role="textbox"]')!;
    expect(box.getAttribute('aria-label')).toBe('Costs, table, row 1, column 1');
    expect(box.closest('[data-text-body]')!.textContent).toBe('firstsecond');
  });

  test('the notes have no box', () => {
    const { box, root } = mounted(benchOf(deckOf()), { page: 's', notes: true });
    expect(box()!.getAttribute('aria-label')).toBe('Speaker notes');
    expect(root.querySelector('[data-text-body]') === null).toBe(true);
  });
});
