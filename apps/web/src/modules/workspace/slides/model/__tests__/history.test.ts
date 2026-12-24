// Undo of one person: one step for each action, typing apart, and nothing of another person's work.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createHistory } from '../history';
import { docOf, paragraphOf } from './docOf';
import { box, layout, master, slide, text } from './cases';

const DECK = { pages: { m: master, l: layout, s: { ...slide, elements: { a: box('A'), t: text(null) } } } };
const TEXT = 'text';

type Shared = Y.Map<unknown>;

function setUp(replayed?: (action: number, sign: 1 | -1) => void) {
  const doc = docOf(DECK);
  const history = createHistory(doc, TEXT, replayed);
  const page = doc.getMap<Shared>('pages').get('s')!;
  const elements = page.get('elements') as Y.Map<Shared>;
  /** An action of one transaction for each write. */
  const act = (...writes: (() => void)[]) =>
    history.step(() => {
      for (const write of writes) {
        history.cut();
        doc.transact(write, history.origin);
      }
    });
  const body = elements.get('t')!.get('body') as Y.XmlFragment;
  const words = () => body.toArray().map((paragraph) => (paragraph as Y.XmlElement).toArray().join('')).join('|');
  const type = (value: string, at = 0) =>
    doc.transact(() => {
      const paragraph = body.get(at) as Y.XmlElement;
      if (paragraph.length === 0) paragraph.insert(0, [new Y.XmlText()]);
      const held = paragraph.get(0) as Y.XmlText;
      held.insert(held.length, value);
    }, TEXT);
  return { doc, history, page, elements, act, body, words, type };
}

/** The same document for a second person, and what each has that the other lacks. */
function other(doc: Y.Doc) {
  const second = new Y.Doc();
  Y.applyUpdate(second, Y.encodeStateAsUpdate(doc));
  const exchange = () => {
    Y.applyUpdate(second, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(second)));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(second, Y.encodeStateVector(doc)));
  };
  return { second, exchange, page: () => second.getMap<Shared>('pages').get('s')! };
}

describe('steps', () => {
  test('one action is one step, whatever number of transactions it takes', () => {
    const { history, page, act } = setUp();
    expect([history.canUndo, history.canRedo, history.undo(), history.redo()]).toEqual([false, false, false, false]);
    act(
      () => page.set('name', 'One'),
      () => page.set('hidden', true),
    );
    expect(history.canUndo).toBe(true);
    expect(history.undo()).toBe(true);
    expect([page.get('name'), page.get('hidden'), history.canUndo, history.canRedo]).toEqual([undefined, undefined, false, true]);
    expect(history.redo()).toBe(true);
    expect([page.get('name'), page.get('hidden'), history.canRedo]).toEqual(['One', true, false]);
    expect(history.undo()).toBe(true);
    expect(page.get('name')).toBe(undefined);
  });

  test('an undo that throws costs its own step and no older one', () => {
    const { doc, history, page, act } = setUp();
    // Each its own key: a value that somebody wrote over later is not taken back.
    for (const key of ['one', 'two', 'three']) act(() => page.set(key, true));
    const left = () => ['one', 'two', 'three'].filter((key) => page.get(key));
    const { manager } = history;
    const { undo } = manager;
    // As Yjs throws (https://github.com/yjs/yjs/issues/858): the step is off the stack, its transaction open.
    manager.undo = () =>
      doc.transact(() => {
        manager.undoStack.pop();
        throw new TypeError('collected');
      }, manager);
    let heard = 0;
    const stop = history.subscribe(() => void (heard += 1));
    expect(() => history.undo()).toThrow('collected');
    stop();
    manager.undo = undo;
    expect([left(), history.canUndo, heard]).toEqual([['one', 'two', 'three'], true, 1]);
    history.undo();
    expect(left()).toEqual(['one', 'three']);
    history.undo();
    expect([left(), history.canUndo]).toEqual([['three'], false]);
    history.redo();
    history.redo();
    expect(left()).toEqual(['one', 'two', 'three']);
  });

  test('two actions are two steps, and so are an action and the typing beside it', () => {
    const { history, page, act, words, type } = setUp();
    type('before');
    act(() => page.set('name', 'One'));
    act(() => page.set('name', 'Two'));
    type(' after');
    history.undo();
    expect([page.get('name'), words()]).toEqual(['Two', 'before']);
    history.undo();
    expect(page.get('name')).toBe('One');
    history.undo();
    expect([page.get('name'), words()]).toEqual([undefined, 'before']);
    history.undo();
    expect(words()).toBe('');
    for (let i = 0; i < 4; i++) history.redo();
    expect([page.get('name'), words()]).toEqual(['Two', 'before after']);
  });

  test('typing in one go is one step, and `cut` ends it', () => {
    const { history, words, type } = setUp();
    type('a');
    type('b');
    history.cut();
    type('c');
    history.undo();
    expect(words()).toBe('ab');
    history.undo();
    expect(words()).toBe('');
  });

  test('typing after a redo is a step of its own', () => {
    const { history, words, type } = setUp();
    type('a');
    history.undo();
    history.redo();
    type('b');
    history.undo();
    expect(words()).toBe('a');
  });

  test('the listener hears once of each step, and of nothing else', () => {
    const { doc, history, page, act, type } = setUp();
    const heard: [boolean, boolean][] = [];
    const stop = history.subscribe(() => heard.push([history.canUndo, history.canRedo]));
    expect([history.undo(), history.redo(), heard]).toStrictEqual([false, false, []]);
    act(() => page.set('name', 'One'));
    history.undo();
    history.redo();
    expect(heard).toStrictEqual([[true, false], [false, true], [true, false]]);
    type('a');
    type('b');
    doc.transact(() => page.set('name', 'Made'), 'structure');
    expect(heard).toHaveLength(4);
    stop();
    history.undo();
    expect(heard).toHaveLength(4);
  });

  test('a step of which nothing is left is told once when it is passed over', () => {
    const { doc, history, page, act } = setUp();
    act(() => page.set('name', 'One'));
    const { exchange, page: theirs } = other(doc);
    theirs().set('name', 'Theirs');
    exchange();
    const heard: [boolean, boolean][] = [];
    history.subscribe(() => heard.push([history.canUndo, history.canRedo]));
    expect([history.canUndo, history.undo()]).toStrictEqual([true, false]);
    expect(heard).toStrictEqual([[false, false]]);
  });

  test('a change of the pictures or of another origin is no step', () => {
    const { doc, history, page } = setUp();
    doc.transact(() => doc.getMap('images').set('i', ['/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', 1, 1]), history.origin);
    doc.transact(() => page.set('name', 'Made'), 'structure');
    expect(history.canUndo).toBe(false);
  });
});

describe('a listener on the manager', () => {
  test('keeps what it put on each step through undo and redo, one transaction at a time', () => {
    const { history, page, act } = setUp();
    const { manager } = history;
    let made = 0;
    // As the text editor does it: a new step is marked, and the other direction takes the mark over.
    manager.on('stack-item-added', ({ stackItem, origin }) => {
      stackItem.meta.set('mine', origin === manager ? manager.currStackItem?.meta.get('mine') : ++made);
    });
    const marks = (stack: typeof manager.undoStack) => stack.map((item) => item.meta.get('mine'));
    act(
      () => page.set('name', 'One'),
      () => page.set('hidden', true),
    );
    act(() => page.set('name', 'Two'));
    expect(marks(manager.undoStack)).toEqual([1, 2, 3]);
    history.undo();
    expect([marks(manager.undoStack), marks(manager.redoStack)]).toEqual([[1, 2], [3]]);
    history.undo();
    expect([marks(manager.undoStack), marks(manager.redoStack)]).toEqual([[], [3, 2, 1]]);
    history.redo();
    history.redo();
    expect([marks(manager.undoStack), marks(manager.redoStack)]).toEqual([[1, 2, 3], []]);
    expect(made).toBe(3);
  });
});

describe('two people', () => {
  test('what another person set after me stays, and undo goes on to my step before', () => {
    const { doc, history, page, act } = setUp();
    act(() => page.set('name', 'Mine first'));
    act(() => page.set('hidden', true));
    act(() => page.set('name', 'Mine later'));
    const { exchange, page: theirs } = other(doc);
    theirs().set('name', 'Theirs');
    exchange();
    expect(history.undo()).toBe(true);
    expect([page.get('name'), page.get('hidden')]).toEqual(['Theirs', undefined]);
    // Only the first step is left, and nothing of it: the name is theirs now.
    expect(history.canUndo).toBe(true);
    expect(history.undo()).toBe(false);
    expect([history.canUndo, page.get('name')]).toEqual([false, 'Theirs']);
  });

  test('a step of which only a part is left takes back that part', () => {
    const { doc, history, page, act } = setUp();
    act(
      () => page.set('name', 'Mine'),
      () => page.set('hidden', true),
    );
    const { exchange, page: theirs } = other(doc);
    theirs().set('name', 'Theirs');
    exchange();
    expect(history.undo()).toBe(true);
    expect([page.get('name'), page.get('hidden')]).toEqual(['Theirs', undefined]);
  });

  test('passing over a step takes the whole of the step before it', () => {
    const told: [number, number][] = [];
    const { doc, history, page, act } = setUp((action, sign) => told.push([action, sign]));
    act(
      () => page.set('name', 'Mine'),
      () => page.set('hidden', true),
    );
    act(() => page.set('pos', 'b'));
    const { exchange, page: theirs } = other(doc);
    theirs().set('pos', 'c');
    exchange();
    expect(history.undo()).toBe(true);
    expect([page.get('name'), page.get('hidden'), page.get('pos'), history.canUndo]).toEqual([undefined, undefined, 'c', false]);
    expect(history.redo()).toBe(true);
    expect([page.get('name'), page.get('hidden'), page.get('pos')]).toEqual(['Mine', true, 'c']);
    // Each action undo or redo went through is told once, the emptied one included.
    expect(told).toEqual([[2, -1], [1, -1], [1, 1]]);
  });

  test('a paragraph I made stays while it holds the text of another person', () => {
    const { doc, history, body, words, type } = setUp();
    doc.transact(() => body.insert(1, [paragraphOf({ content: ['mine'] })]), TEXT);
    const { second, exchange, page: theirs } = other(doc);
    const held = ((theirs().get('elements') as Y.Map<Shared>).get('t')!.get('body') as Y.XmlFragment).get(1) as Y.XmlElement;
    second.transact(() => (held.get(0) as Y.XmlText).insert(4, ' and theirs'));
    exchange();
    history.undo();
    expect(words()).toBe('| and theirs');
    type('', 1);
  });

  test('a paragraph and its text go when only my own were in them', () => {
    const { doc, history, body } = setUp();
    doc.transact(() => body.insert(1, [paragraphOf({ content: ['mine', { el: 'hardBreak' }] })]), TEXT);
    history.undo();
    expect(body.length).toBe(1);
  });

  test('structure is never taken back, whatever a tracked write made', () => {
    const { doc, history, page, elements } = setUp();
    doc.transact(() => {
      const made = new Y.Map<unknown>();
      made.set('body', new Y.XmlFragment());
      elements.set('n', made);
      page.set('name', 'With it');
    }, TEXT);
    history.undo();
    expect([page.get('name'), elements.has('n'), elements.get('n')!.has('body')]).toEqual([undefined, true, true]);
  });
});
