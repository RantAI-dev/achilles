// What arrives and what is seen: rules 4 to 10.
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { fragmentOf, paragraph, textAt } from '../../../../../lib/docSync/__tests__/support/docs';
import * as wire from '../../../../../lib/docSync/__tests__/support/wire';
import { detachDom } from '../../../../../test/dom';
import { openDom, type, unchanged, written } from '../../editor/__tests__/helpers';
import { cursorState } from '../cursorState';
import { flagSide } from '../flag';
import { before, leave, person, stateAt, stranger, two } from './twoPeople';

beforeAll(openDom);
afterEach(leave);
afterAll(detachDom);

// "Shared plan" starts at position 1, "Second point" at position 14.
const AFTER_SHARED = 7;

describe('the caret of another person', () => {
  test('stands where that person put it, with the name of the envelope', async () => {
    const { ada, grace, sync } = await two();
    expect(ada.carets().length).toBe(0);
    grace.select(AFTER_SHARED);
    await sync();

    expect(ada.carets().length).toBe(1);
    const [caret] = ada.carets();
    expect(before(ada.editor(), caret)).toBe('Shared');
    expect(caret.textContent).toBe('Name of grace');
    expect(caret.getAttribute('aria-hidden')).toBe('true');
    expect(caret.getAttribute('contenteditable')).toBe('false');
    expect(caret.className).toMatch(/cal-tone-/);
    expect(caret.className).toContain('select-none');
    // Takes no room: the caret itself is empty and unpadded, and all it shows lies over the text.
    expect(caret.className).not.toMatch(/(^| )(m|p|w|border)[xytblr]?-/);
    expect([...caret.children].every((child) => child.classList.contains('absolute'))).toBe(true);
    // A person's own caret is the browser's.
    expect(grace.carets().length).toBe(0);
  });

  test('has one colour for one person, for everybody', async () => {
    const { ada, grace, h, sync } = await two();
    const other = person(h, 'mira');
    await sync();
    grace.select(AFTER_SHARED);
    await sync();
    other.draw();
    const tone = (className: string) => /cal-tone-\w+/.exec(className)![0];
    expect(tone(ada.carets()[0].className)).toBe(tone(other.carets()[0].className));
  });

  test('comes with a selection as a tint over the chosen text', async () => {
    const { ada, grace, sync } = await two();
    grace.select(1, AFTER_SHARED);
    await sync();
    const tint = ada.editor().view.dom.querySelector('[data-doc-selection]')!;
    expect(tint.textContent!.replace('Name of grace', '')).toBe('Shared');
    expect(tint.className).toMatch(/cal-tone-/);
  });

  test('of the same person in another tab is shown with the same name', async () => {
    const { ada, h, sync } = await two();
    const again = person(h, 'ada');
    await sync();
    again.select(AFTER_SHARED);
    await sync();
    expect(ada.carets().map((caret) => caret.textContent)).toEqual(['Name of ada']);
  });

  test('takes name and user from the envelope, never from the state', async () => {
    const { h, ada, sync } = await two();
    const state = { ...stateAt(ada.editor(), 3), user: { name: 'Mallory' }, displayName: 'Mallory', userId: 'root' };
    h.room.awareness(stranger('c-1', state, { displayName: 'Eve' }));
    await sync();
    expect(ada.carets().map((caret) => caret.textContent)).toEqual(['Eve']);
  });

  test('goes away with a null state', async () => {
    const { h, ada, sync } = await two();
    h.room.awareness(stranger('c-1', stateAt(ada.editor(), 3)));
    await sync();
    expect(ada.carets().length).toBe(1);
    h.room.awareness(stranger('c-1', null));
    await sync();
    expect(ada.carets().length).toBe(0);
  });

  test('is not there for a state of the wrong shape, and nothing is thrown or logged', async () => {
    const { h, ada, sync } = await two();
    const good = stateAt(ada.editor(), 3) as { cursor: { anchor: object; head: object } };
    const logs: unknown[] = [];
    const { error, warn, log } = console;
    console.error = console.warn = console.log = (...args: unknown[]) => logs.push(args);
    try {
      const wrong = [
        {},
        { cursor: 'x' },
        { cursor: { anchor: good.cursor.anchor } },
        { cursor: { anchor: {}, head: {} } },
        { cursor: { anchor: { item: { client: 1, clock: -5 } }, head: good.cursor.head } },
        { cursor: { anchor: { tname: 'other' }, head: { tname: 'other' } } },
        { cursor: { anchor: { item: { client: 999, clock: 5 } }, head: good.cursor.head } },
        { cursor: { anchor: { type: { client: 999, clock: 5 } }, head: good.cursor.head } },
      ];
      wrong.forEach((state, i) => h.room.awareness(stranger(`c-${i}`, state)));
      await sync();
    } finally {
      Object.assign(console, { error, warn, log });
    }
    expect(ada.carets().length).toBe(0);
    expect(logs).toEqual([]);
    expect([...ada.session.getSnapshot().doc!.share.keys()]).toEqual(['default']);
    h.room.awareness(stranger('c-good', good));
    await sync();
    expect(ada.carets().length).toBe(1);
  });

  test('that points into text which has not arrived shows when the text arrives', async () => {
    const { h, ada, sync } = await two();
    const updates: Uint8Array[] = [];
    const watch = (update: Uint8Array) => updates.push(update);
    h.room.doc.on('update', watch);
    fragmentOf(h.room.doc).push([paragraph('Later line')]);
    h.room.doc.off('update', watch);
    const end = Y.createRelativePositionFromTypeIndex(textAt(h.room.doc, 2), 5, -1);
    const state = JSON.parse(JSON.stringify(cursorState({ anchor: end, head: end }))) as Record<string, unknown>;
    h.room.awareness(stranger('c-1', state));
    await sync();
    expect(ada.carets().length).toBe(0);

    for (const conn of h.room.joined()) conn.send(wire.updateFrame(h.room.generation, updates[0]));
    await h.settle();
    expect(ada.carets().length).toBe(1);
    expect(before(ada.editor(), ada.carets()[0])).toBe('Later');
  });

  test('is gone while the connection is, and back when the server sends it again', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    h.room.awareness(stranger('c-ghost', stateAt(ada.editor(), 3)));
    await sync();
    expect(ada.carets().length).toBe(2);

    ada.tab.holdOpen = true;
    h.room.drop(ada.tab.conn());
    await h.advance(5_000);
    ada.draw();
    expect(ada.session.getSnapshot().phase).toBe('reconnecting');
    expect(ada.carets().length).toBe(0);

    ada.tab.openSockets();
    await sync();
    expect(ada.session.getSnapshot().phase).toBe('live');
    expect(ada.carets().map((caret) => caret.textContent)).toEqual(['Name of grace']);
  });

  test('is one of at most 50, those that moved last, drawn once a frame', async () => {
    const { h, ada, sync } = await two();
    const near = stateAt(ada.editor(), 3);
    const far = stateAt(ada.editor(), 5);
    let drawn = 0;
    ada.editor().on('transaction', () => {
      drawn += 1;
    });
    for (let i = 0; i < 60; i += 1) h.room.awareness(stranger(`c-${i}`, near));
    await h.settle();
    expect(ada.waiting()).toBe(1);
    ada.draw();
    expect(drawn).toBe(1);
    const shown = () => ada.carets().map((caret) => caret.dataset.docCaret);
    expect(shown().length).toBe(50);
    expect(shown()).not.toContain('c-9');
    expect(shown()).toContain('c-10');

    h.room.awareness(stranger('c-0', far));
    await sync();
    expect(shown().length).toBe(50);
    expect(shown()).toContain('c-0');
    expect(shown()).not.toContain('c-10');
  });
});

describe('the flag with the name', () => {
  test('shows for 3 s after the caret moved', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    const shown = () => ada.carets()[0].hasAttribute('data-shown');
    expect(shown()).toBe(true);
    await h.advance(2_000);
    expect(shown()).toBe(true);
    await h.advance(1_000);
    expect(shown()).toBe(false);
    grace.select(3);
    await sync();
    expect(shown()).toBe(true);
  });

  test('does not show again while others type around the caret', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    await h.advance(5_000);
    ada.select(1);
    type(ada.editor(), 'Our ');
    await sync();
    expect(ada.carets()[0].hasAttribute('data-shown')).toBe(false);
  });

  test('goes below the line at the top and stays inside the paper at the right', () => {
    const paper = { top: 100, right: 390 };
    const flag = { width: 90, height: 18 };
    expect(flagSide({ left: 20, top: 140 }, flag, paper)).toEqual({ below: false, flip: false });
    expect(flagSide({ left: 20, top: 100 }, flag, paper)).toEqual({ below: true, flip: false });
    expect(flagSide({ left: 350, top: 140 }, flag, paper)).toEqual({ below: false, flip: true });
  });
});

describe('drawing carets', () => {
  test('keeps the caret in the text and its node while this person types before it', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    const [node] = ada.carets();
    ada.select(1);
    for (const letter of 'Our ') {
      type(ada.editor(), letter);
      ada.draw();
      expect(ada.carets()[0] === node).toBe(true);
    }
    expect(before(ada.editor(), node)).toBe('Our Shared');
    await sync();
    await h.settle();
    expect(ada.carets()[0] === node).toBe(true);
    expect(before(ada.editor(), node)).toBe('Our Shared');
  });

  test('keeps its node when all carets are drawn again', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    const [node] = ada.carets();
    const own = () => ada.carets().find((caret) => caret.dataset.docCaret === node.dataset.docCaret)!;
    // Somebody else's caret moves.
    // Read from the other editor, so grace's own caret stays where it is.
    h.room.awareness(stranger('c-1', stateAt(ada.editor(), 16)));
    await sync();
    expect(ada.carets().length).toBe(2);
    expect(own() === node).toBe(true);
    // Somebody else types, which finds every place again.
    h.room.edit((fragment) => fragment.push([paragraph('Third')]));
    await sync();
    expect(own() === node).toBe(true);
  });

  test('stays before what this person types at the same place', async () => {
    const { ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    ada.select(AFTER_SHARED);
    type(ada.editor(), 'x');
    await sync();
    expect(before(ada.editor(), ada.carets()[0])).toBe('Shared');
  });

  test('sends the editor nothing while nothing has to move', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(AFTER_SHARED);
    await sync();
    let drawn = 0;
    ada.editor().on('transaction', () => {
      drawn += 1;
    });
    // Heard again with another role: the list changes, the drawing does not.
    const same = { userId: 'grace', displayName: 'Name of grace', role: 'viewer' as const };
    h.room.awareness(stranger(grace.tab.conn().id, grace.sent().at(-1) as Record<string, unknown>, same));
    await h.settle();
    expect(ada.waiting()).toBe(1);
    ada.draw();
    expect(drawn).toBe(0);

    // Typing far from the caret: the one transaction is the typing's own.
    ada.select(20);
    drawn = 0;
    type(ada.editor(), '!');
    ada.draw();
    expect(drawn).toBe(1);
  });

  test('never puts a caret between two blocks, where it would take room', async () => {
    const { h, ada, sync } = await two();
    ada.editor().commands.selectAll();
    const { anchor, head } = ada.editor().state.selection;
    expect([anchor, head]).toEqual([0, ada.editor().state.doc.content.size]);
    ada.editor().view.dom.focus();
    await sync();
    const mira = person(h, 'mira');
    await sync();
    mira.draw();
    expect(mira.carets().length).toBe(1);
    expect(mira.carets()[0].parentElement!.closest('p') === null).toBe(false);
  });

  test('changes no document and adds no undo step', async () => {
    const { h, ada, grace, sync } = await two();
    const doc = ada.session.getSnapshot().doc!;
    const steps = () => yUndoPluginKey.getState(ada.editor().state)!.undoManager.undoStack.length;
    const changes: unknown[] = [];
    ada.editor().on('transaction', ({ transaction }) => {
      if (transaction.docChanged) changes.push(transaction);
    });
    const seen = written(doc);
    const stack = steps();
    grace.select(1, AFTER_SHARED);
    await sync();
    h.room.awareness(stranger('c-1', stateAt(grace.editor(), 16)));
    await sync();
    await h.advance(5_000);
    h.room.awareness(stranger('c-1', null));
    await sync();
    expect(ada.carets().length).toBe(1);
    expect(changes).toEqual([]);
    expect(unchanged(doc, seen)).toBe(true);
    expect(steps()).toBe(stack);
    expect(ada.session.getSnapshot().unsent).toBe(0);

    ada.select(1);
    type(ada.editor(), '!');
    expect(changes.length).toBe(1);
    expect(unchanged(doc, seen)).toBe(false);
    expect(steps()).toBe(stack + 1);
  });
});
