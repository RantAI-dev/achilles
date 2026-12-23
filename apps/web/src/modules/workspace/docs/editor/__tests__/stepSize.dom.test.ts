// An undo or redo step the editor cannot send is not made.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { detachDom } from '../../../../../test/dom';
import { MAX_UPDATE_BYTES } from '../changeSize';
import { LIMITS } from '../docLimits';
import { bytesIn, needsTrial } from '../stepReach';
import { tryStep } from '../stepSize';
import { block, caret, fromServer, openDom, p, pasteText, shared, type, unchanged, written } from './helpers';
import { closeAll, long, longParagraphs, watched, type Watched } from './sized';

beforeAll(openDom);
afterEach(closeAll);
afterAll(detachDom);

/** Deletes the first `count` blocks. */
function cut({ editor }: Watched, count: number): void {
  let to = 0;
  for (let at = 0; at < count; at += 1) to += editor.state.doc.child(at).nodeSize;
  editor.view.dispatch(editor.state.tr.delete(0, to));
}

/** A document whose one undo step cannot be sent. */
async function twoDeletions() {
  const w = await watched([...longParagraphs(10), p('end')]);
  cut(w, 5);
  cut(w, 5);
  expect(w.undoManager.undoStack).toHaveLength(1);
  return w;
}

function refusesAndKeeps(w: Watched, press: () => void): void {
  const before = written(w.doc);
  const stacks = [w.undoManager.undoStack.length, w.undoManager.redoStack.length];
  press();
  expect(unchanged(w.doc, before)).toBe(true);
  expect([w.undoManager.undoStack.length, w.undoManager.redoStack.length]).toEqual(stacks);
  expect(w.steps).toHaveLength(1);
}

describe('a step the editor cannot send', () => {
  test.each<[string, (w: Watched) => void]>([
    ['the undo command', (w) => void w.editor.commands.undo()],
    ['the keyboard', (w) => void w.editor.commands.keyboardShortcut('Mod-z')],
    ['the undo manager', (w) => void w.undoManager.undo()],
  ])('is not made by %s, and tells what it would bring back', async (_name, press) => {
    const w = await twoDeletions();
    refusesAndKeeps(w, () => press(w));
    const [blocks] = w.steps;
    expect(blocks).toEqual(longParagraphs(10));
  });

  test('is not made by redo either', async () => {
    const w = await watched([p('one'), p('two')]);
    const half = () => pasteText(w.editor, Array.from({ length: 5 }, () => long('x')).join('\n\n'));
    w.editor.commands.setTextSelection(1);
    half();
    // Before the last word, so no block gets two long lines.
    w.editor.commands.setTextSelection(w.editor.state.doc.content.size - 4);
    half();
    expect(w.undoManager.undoStack).toHaveLength(1);
    w.editor.commands.undo();
    expect(shared(w.doc)).toBe('<paragraph>one</paragraph><paragraph>two</paragraph>');
    refusesAndKeeps(w, () => w.editor.commands.redo());
  });

  test('leaves the other steps as they were', async () => {
    const w = await twoDeletions();
    w.undoManager.stopCapturing();
    w.editor.commands.setTextSelection(1);
    type(w.editor, 'a');
    const typed = shared(w.doc);
    w.editor.commands.undo();
    w.editor.commands.undo();
    expect(w.steps).toHaveLength(1);
    w.editor.commands.redo();
    expect(shared(w.doc)).toBe(typed);
  });

  test('is one that would leave a text block over its limit', async () => {
    const w = await watched([p('x'.repeat(LIMITS.maxTextblockBytes + 70_000)), p('end')]);
    cut(w, 1);
    refusesAndKeeps(w, () => w.editor.commands.undo());
  });
});

describe('a small step', () => {
  test('that would fill a text block past its limit is not made', async () => {
    const w = await watched([p('a'.repeat(100_000)), p('end')]);
    w.editor.commands.setTextSelection({ from: 1, to: 40_001 });
    w.editor.commands.deleteSelection();
    fromServer(w.doc, (root) => {
      const words = (root.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      words.insert(words.length, 'b'.repeat(70_000));
    });
    refusesAndKeeps(w, () => w.editor.commands.undo());
  });

  test('that would nest deeper than the limit is not made', async () => {
    let inner = p('deep');
    for (let level = 0; level < LIMITS.maxDepth; level += 1) inner = block('blockquote', [inner]);
    const w = await watched([inner]);
    caret(w.editor, LIMITS.maxDepth + 1);
    expect(w.editor.commands.lift('blockquote')).toBe(true);
    expect(w.refused).toBe(0);
    refusesAndKeeps(w, () => w.editor.commands.undo());
  });
});

test('an item is never counted below the bytes of what it holds', () => {
  const doc = new Y.Doc();
  const wide = String.fromCharCode(0x6f22).repeat(1000);
  const words = doc.getText('words');
  words.insert(0, 'a');
  words.format(0, 1, { link: { href: wide } });
  const mention = new Y.XmlElement('mention');
  doc.getXmlFragment('blocks').insert(0, [mention]);
  mention.setAttribute('label', wide);
  const holding = doc.store.clients
    .get(doc.clientID)!
    .filter((struct): struct is Y.Item => struct instanceof Y.Item)
    .filter(({ content }) => !(content instanceof Y.ContentType) && JSON.stringify(content).includes(wide));
  expect(holding).toHaveLength(2);
  for (const item of holding) expect(bytesIn(item)).toBeGreaterThan(3000);
});

test('a step whose result cannot be shown can still be tried', async () => {
  const w = await watched([p('keep')]);
  // Text straight in the document, which no tree of the editor has a place for.
  const doc = new Y.Doc();
  const root = doc.getXmlFragment('default');
  const manager = new Y.UndoManager(root);
  root.insert(0, [new Y.XmlText('loose')]);
  manager.stopCapturing();
  root.delete(0, 1);
  expect(tryStep(manager, 'undo', w.editor).doc).toBeNull();
});

describe('which steps are tried on a copy', () => {
  const table = (rows: number, cols: number) =>
    block('table', Array.from({ length: rows }, () =>
      block('tableRow', Array.from({ length: cols }, () => block('tableCell', [p('c')]))),
    ));
  const ordinary = () => [p('first line'), block('bulletList', [block('listItem', [p('item')])]), table(3, 3), p('end')];
  const asked = (w: Watched, limits?: Partial<typeof LIMITS>) =>
    needsTrial(w.undoManager.doc, w.undoManager.undoStack, w.editor.state.doc, { ...LIMITS, ...limits });

  test.each<[string, (w: Watched) => void]>([
    ['deleting words', ({ editor }) => void editor.commands.deleteRange({ from: 1, to: 6 })],
    ['deleting a block', (w) => cut(w, 1)],
    ['deleting a table', ({ editor }) => void (caret(editor, 26), editor.commands.deleteTable())],
    ['splitting a block', ({ editor }) => void (caret(editor, 4), editor.commands.splitBlock())],
    ['a mark', ({ editor }) => void (editor.commands.selectAll(), editor.commands.toggleBold())],
  ])('not one after %s in an ordinary document', async (_name, change) => {
    const w = await watched(ordinary());
    change(w);
    expect(w.undoManager.undoStack).toHaveLength(1);
    expect(asked(w)).toBe(false);
  });

  test.each<['maxTableRows' | 'maxTableCols', 'deleteRow' | 'deleteColumn']>([
    ['maxTableRows', 'deleteRow'],
    ['maxTableCols', 'deleteColumn'],
  ])('one that brings back to a table made anew what left it before (%s)', async (key, remove) => {
    const w = await watched([table(3, 3), p('end')]);
    const whole = w.editor.state.doc.child(0).toJSON();
    caret(w.editor, 4);
    w.editor.commands[remove]();
    w.undoManager.stopCapturing();
    w.editor.commands.deleteTable();
    w.editor.commands.undo();
    expect(asked(w, { [key]: 2 })).toBe(true);
    w.editor.commands.undo();
    expect(w.editor.state.doc.child(0).toJSON()).toEqual(whole);
  });

  test.each<[keyof typeof LIMITS, number]>([
    ['maxNodes', 5],
    ['maxTopLevelBlockNodes', 3],
    ['maxTableRows', 2],
    ['maxTableCols', 2],
    ['maxDepth', 2],
    ['maxTextblockBytes', 1],
  ])('one that could reach %s', async (key, limit) => {
    const w = await watched(ordinary());
    cut(w, 3);
    expect(asked(w)).toBe(false);
    expect(asked(w, { [key]: limit })).toBe(true);
  });
});

describe('the measure of a step', () => {
  async function measured(w: Watched) {
    const { bytes } = tryStep(w.undoManager, 'undo', w.editor);
    w.sizes.length = 0;
    w.editor.commands.undo();
    return { bytes, sent: w.sizes.reduce((sum, size) => sum + size, 0) };
  }

  test('is the size of the update the step makes', async () => {
    const w = await watched([...longParagraphs(5), p('end')]);
    cut(w, 5);
    const { bytes, sent } = await measured(w);
    expect(sent).toBeGreaterThan(450_000);
    expect(bytes).toBe(sent);
    expect(w.steps).toEqual([]);
  });

  test('counts what goes into a block an earlier undo brought back', async () => {
    const w = await watched([p(long('a')), p('end')]);
    w.editor.commands.setTextSelection({ from: 1, to: 50_001 });
    w.editor.commands.deleteSelection();
    w.undoManager.stopCapturing();
    cut(w, 1);
    w.editor.commands.undo();
    const { bytes, sent } = await measured(w);
    expect(sent).toBeGreaterThan(50_000);
    expect(bytes).toBe(sent);
  });

  test('of a step within the bound lets it run', async () => {
    const w = await watched([...longParagraphs(6), p('end')]);
    const original = shared(w.doc);
    cut(w, 6);
    w.editor.commands.undo();
    expect(shared(w.doc)).toBe(original);
    expect(Math.max(...w.sizes)).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
  });
});
