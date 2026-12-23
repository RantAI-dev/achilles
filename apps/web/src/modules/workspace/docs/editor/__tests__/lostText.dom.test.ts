// Text a person typed that went with a block somebody else changed at the same moment.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { PmNode } from '../../../../../lib/docCodec';
import { onReceivedBytes } from '../../../../../lib/docSync/receivedBytes';
import { applyServerBytes } from '../../../../../lib/docSync/serverBytes';
import { detachDom } from '../../../../../test/dom';
import { block, caret, loaded, openDom, p, type, text } from './helpers';
import { deliverReversed, pair, pass, sync, type Person } from './pair';

const people: Person[] = [];
beforeAll(openDom);
afterEach(() => {
  for (const { editor } of people.splice(0)) editor.destroy();
});
afterAll(detachDom);

async function two(...blocks: PmNode[]): Promise<[Person, Person]> {
  const made = pair(loaded(...blocks));
  people.push(...made);
  // The binding renders on the next turn of the loop.
  await new Promise((done) => setTimeout(done, 0));
  return made;
}

/** The position just after `text`, which is in one textblock. */
function after({ editor }: Person, text: string): number {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    const found = node.isText ? (node.text ?? '').indexOf(text) : -1;
    if (found >= 0) at = pos + found + text.length;
  });
  expect(at).toBeGreaterThan(-1);
  return at;
}

function typeAfter(who: Person, text: string, typed: string): void {
  caret(who.editor, after(who, text));
  type(who.editor, typed);
}

/** Somebody else puts the block that holds `text` in a quote, which deletes it and writes it anew. */
function wrap(who: Person, text: string): void {
  caret(who.editor, after(who, text));
  who.editor.commands.toggleBlockquote();
}

function select({ editor }: Person, from: number, to: number): void {
  editor.commands.setTextSelection({ from, to });
}

describe('typing while somebody else changes the block', () => {
  test('is reported once the change has settled, and only to the one who typed', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    wrap(b, 'hello');
    sync(a, b);
    expect(a.editor.getText()).not.toContain('world');

    pass(a, 999);
    expect(a.lost).toEqual([]);
    pass(a, 1);
    pass(b, 5000);
    expect(a.lost).toEqual([[' world']]);
    expect(b.lost).toEqual([]);
    pass(a, 5000);
    expect(a.lost).toHaveLength(1);
  });

  test('of two places in one second is one report, in the order typed', async () => {
    const [a, b] = await two(p('one'), p('two'), p('end'));
    typeAfter(a, 'two', ' SECOND');
    typeAfter(a, 'one', ' FIRST');
    wrap(b, 'one');
    wrap(b, 'two');
    sync(a, b);
    pass(a, 1000);
    expect(a.lost).toEqual([[' SECOND', ' FIRST']]);
  });

  test('is not reported when it shows again before the change settled', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    wrap(b, 'hello');
    sync(a, b);
    pass(a, 500);
    typeAfter(a, 'hello', ' world');
    pass(a, 600);
    expect(a.lost).toEqual([]);
  });

  test('that the other had already received is moved along, not lost', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    wrap(b, 'hello');
    sync(a, b);
    pass(a, 5000);
    expect(a.editor.getText()).toContain('hello world');
    expect(a.lost).toEqual([]);
  });

  test('is told apart from what the other had already received, however short', async () => {
    const [a, b] = await two(p('d'), p('end'));
    typeAfter(a, 'd', 'x');
    sync(a, b);
    typeAfter(a, 'dx', 'y');
    wrap(b, 'dx');
    sync(a, b);
    pass(a, 1000);
    expect(a.editor.getText()).toContain('dx');
    expect(a.lost).toEqual([['y']]);
  });

  test('is not told as lost where a redo typed the same words the other already had', async () => {
    const [a, b] = await two(p('d'), p('end'));
    typeAfter(a, 'd', 'x');
    sync(a, b);
    a.editor.commands.undo();
    a.editor.commands.redo();
    typeAfter(a, 'dx', 'y');
    wrap(b, 'dx');
    sync(a, b);
    pass(a, 1000);
    expect(a.editor.getText()).toContain('dx');
    expect(a.lost).toEqual([['y']]);
  });

  test('is still followed after somebody else moved it', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    wrap(b, 'hello');
    sync(a, b);
    // Both now change the block again; this time the words typed since go with it.
    typeAfter(a, 'world', ' again');
    b.editor.commands.lift('blockquote');
    sync(a, b);
    pass(a, 1000);
    expect(a.lost).toEqual([[' again']]);
  });
});

describe('what the other person meant is not reported', () => {
  test('deleting words they had received', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    select(b, after(b, 'hello'), after(b, 'hello world'));
    b.editor.commands.deleteSelection();
    sync(a, b);
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
  });

  test('deleting the whole block that held them', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    select(b, 0, b.editor.state.doc.child(0).nodeSize);
    b.editor.commands.deleteSelection();
    sync(a, b);
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
  });

  test('nothing the person deleted themselves is reported', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    select(a, after(a, 'hello'), after(a, 'hello world'));
    a.editor.commands.deleteSelection();
    wrap(b, 'hello');
    sync(a, b);
    pass(a, 5000);
    expect(a.lost).toEqual([]);
  });

  test('text of others is never reported', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    wrap(a, 'hello');
    wrap(b, 'end');
    sync(a, b);
    pass(a, 5000);
    pass(b, 5000);
    expect([a.lost, b.lost]).toEqual([[], []]);
  });
});

test('text moved into a block that was deleted at the same moment is reported', async () => {
  const [a, b] = await two(block('blockquote', [p('quoted')]), p('tail'), p('end'));
  typeAfter(a, 'tail', ' world');
  sync(a, b);
  // The whole quote, which `deleteSelection` would only empty.
  a.editor.view.dispatch(a.editor.state.tr.delete(0, a.editor.state.doc.child(0).nodeSize));
  caret(b.editor, after(b, 'tail world') - 'tail world'.length);
  b.editor.commands.joinBackward();
  sync(a, b);
  expect(a.editor.getText()).not.toContain('world');
  pass(a, 1000);
  expect(a.lost).toEqual([[' world']]);
});

/** Somebody else deletes the first block. */
const drop = ({ editor }: Person) => editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.child(0).nodeSize));

describe('only text this person typed', () => {
  test('is remembered: not what their undo brings back of others', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    select(a, 1, after(a, 'hello'));
    a.editor.commands.deleteSelection();
    a.editor.commands.undo();
    drop(b);
    sync(a, b);
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('hello');
    expect(a.lost).toEqual([]);
  });

  test.each<[string, (who: Person) => void]>([
    ['an undo', (a) => (select(a, after(a, 'hello'), after(a, 'hello world')), a.editor.commands.deleteSelection(), void a.editor.commands.undo())],
    ['a redo', (a) => (a.editor.commands.undo(), void a.editor.commands.redo())],
  ])('is remembered after %s brought it back', async (_name, again) => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    // Each a step of its own.
    yUndoPluginKey.getState(a.editor.state)!.undoManager.stopCapturing();
    again(a);
    expect(a.editor.getText()).toContain('hello world');
    drop(b);
    sync(a, b);
    pass(a, 1000);
    expect(a.lost).toEqual([[' world']]);
  });

  test('holds no line break that a change of the block wrote', async () => {
    const broken = block('paragraph', [text('one'), block('hardBreak'), text('two')]);
    const [a, b] = await two(block('blockquote', [broken]), p('end'));
    caret(a.editor, 3);
    a.editor.commands.toggleCodeBlock();
    drop(b);
    sync(a, b);
    pass(a, 1000);
    expect(a.lost).toEqual([]);
  });

  test.each<[string, (who: Person) => void]>([
    ['moved', (a) => void (caret(a.editor, after(a, 'hello')), a.editor.commands.splitBlock())],
    ['brought back by undo', (a) => (select(a, after(a, 'hello'), after(a, 'hello world')), a.editor.commands.deleteSelection(), void a.editor.commands.undo())],
  ])('is not told of when it was %s while another deleted it on purpose', async (_name, rewrite) => {
    const [a, b] = await two(block('blockquote', [p('hello')]), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    yUndoPluginKey.getState(a.editor.state)!.undoManager.stopCapturing();
    rewrite(a);
    drop(b);
    sync(a, b);
    pass(a, 1000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
  });

  test('inside the same letters is told as lost', async () => {
    const [a, b] = await two(p('ab'), p('end'));
    caret(a.editor, 2);
    type(a.editor, 'ab');
    wrap(b, 'ab');
    sync(a, b);
    pass(a, 1000);
    expect(a.lost).toEqual([['ab']]);
  });
});

test('text another took on purpose and that shows again is not reported', async () => {
  const [a, b] = await two(p('hello'), p('end'));
  typeAfter(a, 'hello', 'hello');
  drop(b);
  sync(a, b);
  typeAfter(a, 'end', 'hello');
  pass(a, 1000);
  expect(a.editor.getText()).toContain('hello');
  expect(a.lost).toEqual([]);
});

test('an undo looks at what it brings back, not at all that was typed', async () => {
  const [a] = await two(p('start'), p('end'));
  const text = 'word '.repeat(100);
  for (let written = 0; written < 100; written += 1) {
    const paragraph = { type: 'paragraph', content: [{ type: 'text', text }] };
    a.editor.commands.insertContentAt(a.editor.state.doc.content.size, paragraph);
  }
  const { undoManager } = yUndoPluginKey.getState(a.editor.state)!;
  undoManager.stopCapturing();
  select(a, after(a, 'st'), after(a, 'start'));
  a.editor.commands.deleteSelection();
  const { clients } = a.doc.store;
  const find = clients.get.bind(clients);
  let looked = 0;
  clients.get = (client) => ((looked += 1), find(client));
  a.editor.commands.undo();
  expect(a.editor.getText()).toContain('start');
  // Far below the characters typed, however the step itself is found.
  expect(looked).toBeLessThan(1000);
});

describe('updates as they may arrive', () => {
  test('two that hold the same change hide no loss', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', 'hello');
    const seen = Y.encodeStateVector(b.doc);
    wrap(b, 'hello');
    const again = Y.encodeStateAsUpdate(b.doc, seen);
    expect(applyServerBytes(a.doc, [...b.out.splice(0), again])).toBe(true);
    pass(a, 1000);
    expect(a.lost).toEqual([['hello']]);
  });

  test('a move that arrives before what it builds on is still followed', async () => {
    const [a, b] = await two(block('blockquote', [p('quoted')]), p('tail'), p('end'));
    typeAfter(a, 'tail', ' world');
    sync(a, b);
    drop(a);
    typeAfter(b, 'end', ' more');
    caret(b.editor, after(b, 'tail world') - 'tail world'.length);
    b.editor.commands.joinBackward();
    deliverReversed(b, a);
    pass(a, 1000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([[' world']]);
  });

  test('a deletion that waits for the change before it is still one that was meant', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    wrap(b, 'hello');
    const first = b.out.splice(0);
    select(b, after(b, 'hello'), after(b, 'hello world'));
    b.editor.commands.deleteSelection();
    applyServerBytes(a.doc, b.out.splice(0));
    applyServerBytes(a.doc, first);
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
  });

  test('a loss is told although a change before it never arrives', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    typeAfter(b, 'end', ' more');
    // This one is lost on its way.
    b.out.splice(0);
    wrap(b, 'hello');
    applyServerBytes(a.doc, b.out.splice(0));
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
    pass(a, 5000);
    pass(a, 1000);
    expect(a.lost).toEqual([[' world']]);
  });

  test('one that takes the old place of a move that has not arrived waits for it', async () => {
    const [a, b] = await two(block('blockquote', [p('hello')]), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    caret(b.editor, after(b, 'hello'));
    b.editor.commands.toggleCodeBlock();
    const moved = b.out.splice(0);
    drop(b);
    applyServerBytes(a.doc, b.out.splice(0));
    applyServerBytes(a.doc, moved);
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
  });

  test('a write made while one is applied does not hide what it deleted', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    typeAfter(a, 'hello', ' world');
    sync(a, b);
    select(b, after(b, 'hello'), after(b, 'hello world'));
    b.editor.commands.deleteSelection();
    // As when the editor has to correct what arrived, which it writes back at once.
    const fragment = a.doc.getXmlFragment('default');
    const correct = () => {
      fragment.unobserveDeep(correct);
      a.doc.transact(() => fragment.push([new Y.XmlElement('paragraph')]));
    };
    fragment.observeDeep(correct);
    sync(a, b);
    pass(a, 5000);
    expect(a.editor.getText()).not.toContain('world');
    expect(a.lost).toEqual([]);
  });

  test('one that cannot be read leaves the editor working', async () => {
    const [a] = await two(p('hello'), p('end'));
    expect(applyServerBytes(a.doc, [new Uint8Array([255, 255, 255, 255, 255])])).toBe(false);
    typeAfter(a, 'hello', ' world');
    expect(a.editor.getText()).toContain('hello world');
  });

  test('a listener that fails does not fail the update', async () => {
    const [a, b] = await two(p('hello'), p('end'));
    onReceivedBytes(a.doc, () => {
      throw new Error('listener');
    });
    typeAfter(b, 'hello', ' there');
    expect(applyServerBytes(a.doc, b.out.splice(0))).toBe(true);
    expect(a.editor.getText()).toContain('hello there');
  });
});
