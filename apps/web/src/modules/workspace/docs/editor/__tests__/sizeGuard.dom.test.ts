// A change that could not be sent, or that breaks a limit of the document, is not made.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { detachDom } from '../../../../../test/dom';
import { MAX_UPDATE_BYTES, writtenBytes } from '../changeSize';
import { breaksLimit, LIMITS } from '../docLimits';
import { fits } from '../sizeGuard';
import { block, caret, openDom, p, pasteText, shared, type, unchanged, written } from './helpers';
import { closeAll, long, longParagraphs, watched, type Watched } from './sized';

beforeAll(openDom);
afterEach(closeAll);
afterAll(detachDom);

const MANY_LINES = Array.from({ length: 9 }, () => long('x')).join('\n\n');
const paragraphs = () => Array.from({ length: 9 }, () => p(long('x')));

/** A plugin of a part that appends much to a change which itself is small. */
const Appender = Extension.create({
  name: 'appender',
  addProseMirrorPlugins: () => [
    new Plugin({
      appendTransaction: (transactions, _old, state) => {
        if (!transactions.some((tr) => tr.getMeta('append'))) return null;
        const nodes = paragraphs().map((node) => state.schema.nodeFromJSON(node));
        return state.tr.insert(state.doc.content.size, nodes);
      },
    }),
  ],
});

/** A part that takes a drop, which the editor itself ignores. */
const Dropper = Extension.create({
  name: 'dropper',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDrop: (view) => {
            view.dispatch(view.state.tr.insert(0, view.state.schema.nodeFromJSON(block('blockquote', paragraphs()))));
            return true;
          },
        },
      }),
    ];
  },
});

/** The ways a large change gets into an editor. */
const ways: Record<string, (w: Watched) => void> = {
  paste: ({ editor }) => pasteText(editor, MANY_LINES),
  'a drop a part takes': ({ editor }) => {
    // happy-dom has no layout, so no place under the pointer.
    editor.view.posAtCoords = () => ({ pos: 6, inside: -1 });
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: new DataTransfer() });
    editor.view.dom.dispatchEvent(drop);
  },
  command: ({ editor }) => void editor.commands.insertContent(paragraphs()),
  "a part's plugin": ({ editor }) => {
    const quote = editor.schema.nodeFromJSON(block('blockquote', paragraphs()));
    editor.view.dispatch(editor.state.tr.insert(0, quote));
  },
};

describe('a change too large to send', () => {
  test.each(Object.keys(ways))('by %s is refused whole and reported once', async (way) => {
    const w = await watched([p('start')], [Dropper]);
    caret(w.editor, 6);
    const before = written(w.doc);
    ways[way](w);
    expect(unchanged(w.doc, before)).toBe(true);
    expect(w.editor.getText()).toBe('start');
    expect(w.refused).toBe(1);
  });

  test("appended by a part's plugin is refused, and what it was appended to stays", async () => {
    const w = await watched([p('start')], [Appender]);
    w.editor.view.dispatch(w.editor.state.tr.insertText('a', 1).setMeta('append', true));
    expect(w.editor.getText()).toBe('astart');
    expect(w.refused).toBe(1);
    expect(Math.max(...w.sizes)).toBeLessThan(1000);
  });

  test("appended by a part's plugin, deleting more than can be brought back, is refused", async () => {
    const Deleter = Extension.create({
      name: 'deleter',
      addProseMirrorPlugins: () => [
        new Plugin({
          appendTransaction: (transactions, _old, state) =>
            transactions.some((tr) => tr.getMeta('empty')) ? state.tr.delete(0, state.doc.content.size) : null,
        }),
      ],
    });
    const w = await watched(longParagraphs(9), [Deleter]);
    w.editor.view.dispatch(w.editor.state.tr.insertText('a', 1).setMeta('empty', true));
    expect(w.editor.state.doc.childCount).toBe(9);
    expect(w.refused).toBe(1);
  });

  test('smaller than the bound is made', async () => {
    const w = await watched([p('start')]);
    caret(w.editor, 6);
    pasteText(w.editor, Array.from({ length: 8 }, () => long('x')).join('\n\n'));
    expect(w.refused).toBe(0);
    expect(w.sizes).toHaveLength(1);
    expect(w.sizes[0]).toBeGreaterThan(700_000);
    expect(w.sizes[0]).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
  });
});

describe('a limit of the document', () => {
  const full = 'x'.repeat(LIMITS.maxTextblockBytes);

  test('on the bytes of a text block stops the typing', async () => {
    const w = await watched([p(full)]);
    caret(w.editor, 1);
    const before = written(w.doc);
    type(w.editor, 'a');
    expect(unchanged(w.doc, before)).toBe(true);
    expect(w.refused).toBe(1);
  });

  test('that was broken already leaves room to make it smaller', async () => {
    const w = await watched([p(`${full}yy`)]);
    w.editor.commands.setTextSelection({ from: 1, to: 2 });
    w.editor.commands.deleteSelection();
    expect(w.refused).toBe(0);
    expect(w.sizes).toHaveLength(1);
    // It is still over, so it may not grow again.
    type(w.editor, 'a');
    expect(w.refused).toBe(1);
    expect(w.sizes).toHaveLength(1);
  });

  test('on the depth stops another level', async () => {
    let inner = p('deep');
    for (let level = 1; level < LIMITS.maxDepth; level += 1) inner = block('blockquote', [inner]);
    const w = await watched([inner]);
    caret(w.editor, LIMITS.maxDepth);
    const before = shared(w.doc);
    w.editor.commands.wrapIn('blockquote');
    expect(shared(w.doc)).toBe(before);
    expect(w.refused).toBeGreaterThan(0);
  });

  test('on the depth stops an input rule', async () => {
    let inner = p();
    for (let level = 1; level < LIMITS.maxDepth; level += 1) inner = block('blockquote', [inner]);
    const w = await watched([inner]);
    caret(w.editor, LIMITS.maxDepth);
    type(w.editor, '> ');
    expect(w.refused).toBe(1);
    expect(shared(w.doc).match(/<blockquote>/g)).toHaveLength(LIMITS.maxDepth - 1);
  });

  test.each([
    ['maxNodes', 3],
    ['maxTopLevelBlockNodes', 1],
    ['maxTableRows', 1],
    ['maxTableCols', 1],
  ] as const)('%s is counted', async (key, limit) => {
    const table = (rows: number, cols: number) =>
      block('table', Array.from({ length: rows }, () =>
        block('tableRow', Array.from({ length: cols }, () => block('tableCell', [p('c')]))),
      ));
    const { editor } = await watched([p('a')]);
    const doc = (json: ReturnType<typeof p>[]) => editor.schema.nodeFromJSON({ type: 'doc', content: json });
    const small = doc([table(1, 1)]);
    const big = key === 'maxTopLevelBlockNodes' ? doc([p('a'), p('b')]) : doc([table(2, 2)]);
    expect(breaksLimit(small, big, { ...LIMITS, [key]: limit })).toBe(true);
    expect(breaksLimit(small, big)).toBe(false);
    expect(breaksLimit(big, small, { ...LIMITS, [key]: 0 })).toBe(false);
  });
});

test('the rows and columns of a table inside a table are counted', async () => {
  const { editor } = await watched([p('a')]);
  const table = (rows: number, cols: number, inner: ReturnType<typeof p>) =>
    block('table', Array.from({ length: rows }, () =>
      block('tableRow', Array.from({ length: cols }, () => block('tableCell', [inner]))),
    ));
  const doc = (content: ReturnType<typeof p>) => editor.schema.nodeFromJSON({ type: 'doc', content: [content] });
  const nested = doc(table(1, 1, table(3, 2, p('c'))));
  expect(breaksLimit(doc(p('a')), nested, { ...LIMITS, maxTableRows: 2 })).toBe(true);
  expect(breaksLimit(doc(p('a')), nested, { ...LIMITS, maxTableCols: 1 })).toBe(true);
});

test('a mark set on or taken off much text is made, and counted no lower than its update', async () => {
  const w = await watched(longParagraphs(9));
  const short: string[] = [];
  w.editor.on('transaction', ({ transaction }) => {
    const sent = w.sizes.splice(0).reduce((sum, size) => sum + size, 0);
    if (!transaction.docChanged) return;
    const counted = writtenBytes(transaction.before, w.editor.state.doc);
    if (sent > counted) short.push(`${sent} > ${counted}`);
  });
  for (const press of ['toggleBold', 'toggleItalic', 'toggleBold', 'toggleItalic'] as const) {
    w.editor.commands.selectAll();
    w.editor.commands[press]();
  }
  expect(w.refused).toBe(0);
  expect(short).toEqual([]);
});

test('the check of a key press in 10,000 paragraphs takes under 5 ms', async () => {
  const { editor } = await watched(Array.from({ length: 10_000 }, (_, at) => p(`paragraph ${at}`)));
  const times: number[] = [];
  let { state } = editor;
  for (let press = 0; press < 21; press += 1) {
    const tr = state.tr.insertText('a', 60_000);
    const started = performance.now();
    expect(fits(state.doc, tr.doc)).toBe(true);
    // Whether it takes away much is asked as well.
    writtenBytes(tr.doc, state.doc);
    times.push(performance.now() - started);
    state = state.apply(state.tr.insertText('a', 60_000));
  }
  expect(times.sort((a, b) => a - b)[10]).toBeLessThan(5);
});

describe('deleting more than one update may bring back', () => {
  async function replaceAll() {
    const w = await watched(longParagraphs(9));
    const original = shared(w.doc);
    w.editor.commands.setTextSelection({ from: 1, to: w.editor.state.doc.content.size - 1 });
    type(w.editor, 'z');
    return { w, original };
  }

  test('is done in steps, with the typed text last and the caret after it', async () => {
    const { w } = await replaceAll();
    expect(w.refused).toBe(0);
    expect(shared(w.doc)).toBe('<paragraph>z</paragraph>');
    expect(w.editor.state.selection.toJSON()).toEqual({ type: 'text', anchor: 2, head: 2 });
    expect(w.undoManager.undoStack.length).toBeGreaterThan(1);
  });

  test('can be undone step by step, each small enough to send', async () => {
    const { w, original } = await replaceAll();
    w.sizes.length = 0;
    let presses = 0;
    while (w.undoManager.undoStack.length > 0 && presses < 20) {
      w.editor.commands.undo();
      presses += 1;
    }
    expect(w.steps).toEqual([]);
    expect(shared(w.doc)).toBe(original);
    expect(presses).toBeGreaterThan(1);
    expect(Math.max(...w.sizes)).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
  });

  test.each<[string, (w: Watched) => void]>([
    ['one list', ({ editor }) => void (editor.commands.selectAll(), editor.commands.deleteSelection())],
    ['one table', ({ editor }) => void (editor.commands.setTextSelection(5), editor.commands.deleteTable())],
  ])('is done in steps inside %s too', async (kind, remove) => {
    const paragraphs = longParagraphs(9);
    const holder =
      kind === 'one list'
        ? block('bulletList', paragraphs.map((inner) => block('listItem', [inner])))
        : block('table', paragraphs.map((inner) => block('tableRow', [block('tableCell', [inner])])));
    const w = await watched([holder, p('end')]);
    const original = shared(w.doc);
    remove(w);
    expect(w.refused).toBe(0);
    expect(w.editor.getText().replace(/\s/g, '')).not.toContain('a');
    expect(w.undoManager.undoStack.length).toBeGreaterThan(1);
    while (w.undoManager.undoStack.length > 0 && w.steps.length === 0) w.editor.commands.undo();
    expect(w.steps).toEqual([]);
    expect(shared(w.doc)).toBe(original);
    expect(Math.max(...w.sizes)).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
  });

  test('is made whole when it is small', async () => {
    const w = await watched(longParagraphs(5));
    w.editor.commands.selectAll();
    w.editor.commands.deleteSelection();
    expect(w.undoManager.undoStack).toHaveLength(1);
  });

});
