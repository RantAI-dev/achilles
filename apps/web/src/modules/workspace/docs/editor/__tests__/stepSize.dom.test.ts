// An undo or redo step the editor cannot send is not made.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { detachDom } from '../../../../../test/dom';
import { MAX_UPDATE_BYTES } from '../changeSize';
import { LIMITS } from '../docLimits';
import { tryStep } from '../stepSize';
import { openDom, p, pasteText, shared, type, unchanged, written } from './helpers';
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
