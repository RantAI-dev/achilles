// A composition is one step of the deck's own undo, however long the person thinks meanwhile.
import '@testing-library/react';
import { afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import * as Y from 'yjs';
import { createHistory } from '../../model/history';
import { TEXT_ORIGIN } from '../textSteps';
import { benchOf, bodyIn, compose, ctrl, deckOf, end, fromOther, open, openDom, select, textNode, type, wait, words } from './bench';

beforeAll(openDom);
afterEach(() => void setSystemTime());

const WORD = ['に', 'にほ', 'にほん', '日本'];
const later = (ms: number) => void setSystemTime(Date.now() + ms);
/** Longer than typing holds together. */
const pause = () => later(700);

/** Each a composition of its own, as a Korean input method makes them. */
const SYLLABLES = [['ㅎ', '하', '한'], ['ㄱ', '그', '글']];

function opened() {
  // The clock stands still but for `pause`.
  setSystemTime(new Date());
  const bench = benchOf(deckOf([{ content: ['ab'] }, { content: ['cd'] }]));
  bench.undo.destroy();
  const history = createHistory(bench.doc, TEXT_ORIGIN);
  const text = open({ ...bench, model: { ...bench.model, history } });
  const { editor } = text;
  editor.view.focus();
  end(editor, 0);
  const line = (at = 0) => words(bodyIn(bench.doc))[at];
  const slow = (steps = WORD, between: (step: number) => void = () => {}) => {
    const held = line();
    return compose(editor, textNode(editor.view.dom, held), held.length, steps, (step) => {
      between(step);
      pause();
    });
  };
  const quick = async (at = 0, of = SYLLABLES, between = () => {}) => {
    for (const steps of of) await compose(editor, textNode(editor.view.dom, line(at)), line(at).length, steps, between);
  };
  const send = (name: string, data = '') => editor.view.dom.dispatchEvent(new CompositionEvent(name, { bubbles: true, data }));
  /** The line after each press of undo, until nothing is left. */
  const back = () => {
    const seen: string[] = [];
    while (history.undo() === true) seen.push(line());
    return seen;
  };
  /** Quick typing is one step again, and typing after a pause another. */
  const typesAsBefore = () => {
    const { undoStack, captureTimeout } = history.manager;
    pause();
    const before = undoStack.length;
    type(editor, 'xy');
    pause();
    type(editor, 'z');
    expect([captureTimeout, undoStack.length - before]).toEqual([500, 2]);
    history.undo();
    history.undo();
  };
  return { doc: bench.doc, history, line, slow, quick, send, back, typesAsBefore, ...text };
}

describe('a slow composition', () => {
  test('is one step, apart from what was typed right before it and after it', async () => {
    const { editor, line, slow, back } = opened();
    type(editor, 'x');
    await slow();
    expect(line()).toBe('abx日本');
    ctrl(editor, 'z');
    expect(line()).toBe('abx');
    ctrl(editor, 'z', true);
    expect(line()).toBe('abx日本');
    pause();
    end(editor, 0);
    type(editor, 'y');
    expect(back()).toEqual(['abx日本', 'abx', 'ab']);
  });

  test('holds the write that the browser makes after the end', async () => {
    const { editor, line, send, back, typesAsBefore } = opened();
    const node = textNode(editor.view.dom, 'ab');
    send('compositionstart');
    node.appendData('に');
    document.getSelection()!.collapse(node, 3);
    await wait(60);
    pause();
    send('compositionend', '日');
    node.replaceData(2, 1, '日');
    await wait(60);
    expect(line()).toBe('ab日');
    typesAsBefore();
    expect(back()).toEqual(['ab']);
  });

  test('and the next one after a pause are two steps', async () => {
    const { slow, back, typesAsBefore } = opened();
    await slow();
    pause();
    await slow(['ご', '語']);
    typesAsBefore();
    expect(back()).toEqual(['ab日本', 'ab']);
  });

  test('that is cancelled leaves typing as it was', async () => {
    const { line, slow, typesAsBefore } = opened();
    await slow(['に', 'にほ', '']);
    expect(line()).toBe('ab');
    typesAsBefore();
  });

  test('takes nothing of another person', async () => {
    const { doc, line, slow, back, typesAsBefore } = opened();
    await slow(WORD, () => fromOther(doc, (theirs) => ((bodyIn(theirs).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, '!')));
    expect(line()).toBe('!!!!ab日本');
    typesAsBefore();
    expect(back()).toEqual(['!!!!ab']);
  });

  test('is parted by an action in the middle, which stays a step of its own', async () => {
    const { doc, history, slow, back, typesAsBefore } = opened();
    const page = doc.getMap<Y.Map<unknown>>('pages').get('s')!;
    const act = () =>
      void history.step(() => {
        for (const key of ['name', 'hidden']) {
          history.cut();
          doc.transact(() => page.set(key, 'x'), history.origin);
        }
      });
    await slow(WORD, (step) => step === 1 && act());
    typesAsBefore();
    expect(back()).toEqual(['abにほ', 'abにほ', 'ab']);
    expect([page.get('name'), page.get('hidden')]).toEqual([undefined, undefined]);
  });

  test('is taken back as far as it is by an undo in the middle', async () => {
    const { editor, history, line, send, typesAsBefore } = opened();
    type(editor, 'x');
    const node = textNode(editor.view.dom, 'abx');
    send('compositionstart');
    for (const value of ['に', 'にほ']) {
      node.replaceData(3, node.length - 3, value);
      document.getSelection()!.collapse(node, node.length);
      await wait(60);
      pause();
    }
    history.undo();
    expect(line()).toBe('abx');
    send('compositionend');
    await wait(60);
    expect(line()).toBe('abx');
    typesAsBefore();
  });
});

describe('compositions that follow each other quickly', () => {
  test('are one step, which leaves the text before them whole', async () => {
    const { editor, line, quick, back, typesAsBefore } = opened();
    type(editor, 'x');
    await quick();
    expect(line()).toBe('abx한글');
    ctrl(editor, 'z');
    expect(line()).toBe('abx');
    ctrl(editor, 'z', true);
    expect(line()).toBe('abx한글');
    typesAsBefore();
    expect(back()).toEqual(['abx', 'ab']);
  });

  test('are measured from the end of one to the start of the next, however slow each is', async () => {
    const { quick, back } = opened();
    const { quick: pausing, back: backThere } = opened();
    // The clock of a step moves before the end of the composition, as while a candidate is chosen.
    await quick(0, SYLLABLES, pause);
    expect(back()).toEqual(['ab']);
    await pausing(0, [SYLLABLES[0]], pause);
    later(500);
    await pausing(0, [SYLLABLES[1]], pause);
    expect(backThere()).toEqual(['ab한', 'ab']);
  });

  test('are two steps with a pause between them', async () => {
    const { quick, back } = opened();
    await quick(0, [SYLLABLES[0]]);
    pause();
    await quick(0, [SYLLABLES[1]]);
    expect(back()).toEqual(['ab한', 'ab']);
  });

  test('are parted by a letter typed between them', async () => {
    const { editor, quick, back } = opened();
    await quick(0, [SYLLABLES[0]]);
    type(editor, 'x');
    await quick(0, [SYLLABLES[1]]);
    expect(back()).toEqual(['ab한x', 'ab']);
  });

  test('are parted by a space that the same key types which ended the first', async () => {
    const { editor, line, send, quick, back } = opened();
    const node = textNode(editor.view.dom, 'ab');
    send('compositionstart');
    node.appendData('한');
    document.getSelection()!.collapse(node, 3);
    await wait(60);
    send('compositionend', '한');
    type(editor, ' ');
    await quick(0, [SYLLABLES[1]]);
    expect(line()).toBe('ab한 글');
    expect(back()).toEqual(['ab한 ', 'ab']);
  });

  test('are not parted by what the browser changed last and nobody has read yet', async () => {
    const { editor, line, send, quick, back } = opened();
    const node = textNode(editor.view.dom, 'ab');
    send('compositionstart');
    node.appendData('하');
    document.getSelection()!.collapse(node, 3);
    await wait(60);
    node.replaceData(2, 1, '한');
    send('compositionend', '한');
    await wait(60);
    await quick(0, [SYLLABLES[1]]);
    expect(line()).toBe('ab한글');
    expect(back()).toEqual(['ab']);
  });

  test('are not parted by another person', async () => {
    const { doc, quick, back } = opened();
    await quick(0, [SYLLABLES[0]]);
    fromOther(doc, (theirs) => ((bodyIn(theirs).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, '!'));
    await quick(0, [SYLLABLES[1]]);
    expect(back()).toEqual(['ab']);
  });

  test('are parted by an undo between them', async () => {
    const { history, line, quick, back } = opened();
    await quick(0, [SYLLABLES[0]]);
    history.undo();
    await quick(0, [SYLLABLES[1]]);
    expect(line()).toBe('ab글');
    expect(back()).toEqual(['ab']);
  });

  test('are one step in two places too, as quick typing is', async () => {
    const typed = opened();
    type(typed.editor, 'x');
    select(typed.editor, 1, 2);
    type(typed.editor, 'y');
    expect([typed.line(), typed.line(1), typed.back()]).toEqual(['abx', 'cdy', ['ab']]);
    const composed = opened();
    await composed.quick(0, [SYLLABLES[0]]);
    select(composed.editor, 1, 2);
    await composed.quick(1, [SYLLABLES[1]]);
    expect([composed.line(), composed.line(1), composed.back()]).toEqual(['ab한', 'cd글', ['ab']]);
  });
});

describe('typing is as before when a composition is left open', () => {
  const half = async () => {
    const made = opened();
    made.send('compositionstart');
    textNode(made.editor.view.dom, 'ab').appendData('に');
    await wait(60);
    expect(made.history.manager.captureTimeout).toBe(Infinity);
    return made;
  };

  test.each([
    ['the text is closed', ({ close }) => close()],
    ['the document is gone', ({ lose }) => lose()],
    ['the text turns read-only', ({ editor }) => editor.setEditable(false, false)],
    ['the browser says nothing, and a key follows', ({ editor }) => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', keyCode: 65, bubbles: true }))],
  ] as [string, (made: ReturnType<typeof opened>) => void][])('%s', async (_name, leave) => {
    const made = await half();
    leave(made);
    expect([made.history.manager.captureTimeout, made.line()]).toEqual([500, 'abに']);
    expect(made.back()).toEqual(['ab']);
  });

  test('a key of the input method does not end it', async () => {
    const { editor, history } = await half();
    for (const key of [{ keyCode: 229 }, { keyCode: 13, isComposing: true }]) editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...key }));
    expect(history.manager.captureTimeout).toBe(Infinity);
  });

  test('a text that is read-only holds nothing', () => {
    const { editor, history, send } = opened();
    editor.setEditable(false, false);
    send('compositionstart');
    expect(history.manager.captureTimeout).toBe(500);
  });
});
