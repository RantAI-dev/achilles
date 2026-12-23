// What this person's editor sends: rules 1 to 3, over the real session and the fake room.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import { detachDom } from '../../../../../test/dom';
import { openDom, type } from '../../editor/__tests__/helpers';
import { readCursor } from '../cursorState';
import { before, leave, person, two } from './twoPeople';

beforeAll(openDom);
afterEach(leave);
afterAll(detachDom);

const blur = (dom: HTMLElement) => dom.blur();

describe('the caret this person sends', () => {
  test('goes out when the person puts it in the text, not before', async () => {
    const { ada, sync } = await two();
    expect(ada.sent()).toEqual([]);
    ada.select(3);
    await sync();
    expect(ada.sent().length).toBeGreaterThan(0);
    expect(readCursor(ada.sent().at(-1)) === null).toBe(false);
    expect(JSON.stringify(ada.sent().at(-1)).length).toBeLessThanOrEqual(4096);
  });

  test('moves with what the person types', async () => {
    const { ada, grace, sync } = await two();
    grace.select(7);
    await sync();
    type(grace.editor(), ' new');
    await sync();
    expect(before(ada.editor(), ada.carets()[0])).toBe('Shared new');
  });

  test('is not sent again for what another person typed before it', async () => {
    const { ada, grace, sync } = await two();
    grace.select(7);
    await sync();
    const count = grace.sent().length;
    ada.select(1);
    type(ada.editor(), 'Our ');
    await sync();
    expect(grace.editor().getText()).toContain('Our Shared');
    expect(grace.sent().length).toBe(count);

    grace.select(2);
    await sync();
    expect(grace.sent().length).toBe(count + 1);
  });

  test('stays 30 s after the editor lost the focus, and returns with it', async () => {
    const { h, ada, sync } = await two();
    ada.select(3);
    await sync();
    const count = ada.sent().length;
    blur(ada.editor().view.dom);
    await h.advance(29_000);
    expect(ada.sent().length).toBe(count);
    await h.advance(1_500);
    expect(ada.sent().at(-1)).toBeNull();
    ada.editor().view.dom.focus();
    await sync();
    expect(readCursor(ada.sent().at(-1)) === null).toBe(false);
  });

  test('is cleared at once when the page is hidden', async () => {
    const { ada, sync } = await two();
    ada.select(3);
    await sync();
    ada.tab.setVisible(false);
    await sync();
    expect(ada.sent().at(-1)).toBeNull();
    ada.tab.setVisible(true);
    await sync();
    expect(readCursor(ada.sent().at(-1)) === null).toBe(false);
  });

  test('goes out for a viewer who puts it in the text', async () => {
    const h = new Harness();
    h.room.setRole('vera', 'viewer');
    const vera = person(h, 'vera');
    await h.advance(200);
    expect(vera.editor().isEditable).toBe(false);
    expect(vera.sent()).toEqual([]);

    const words = vera.editor().view.dom.querySelector('p')!.firstChild!;
    document.getSelection()!.collapse(words, 2);
    vera.editor().commands.setTextSelection(3);
    document.dispatchEvent(new Event('selectionchange'));
    await h.advance(200);
    expect(readCursor(vera.sent().at(-1)) === null).toBe(false);

    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    await h.advance(31_000);
    expect(vera.sent().at(-1)).toBeNull();
  });

  test('is cleared when the editor goes away', async () => {
    const { h, ada, sync } = await two();
    ada.select(3);
    await sync();
    ada.follow.destroy();
    await h.advance(200);
    expect(ada.sent().at(-1)).toBeNull();
    const count = ada.sent().length;
    await h.advance(60_000);
    expect(ada.sent().length).toBe(count);
  });

  test('of the old document is not sent after a restore', async () => {
    const { h, ada, sync } = await two();
    ada.select(3);
    await sync();
    const old = ada.editor();
    const sockets = ada.tab.sockets.length;
    h.room.restore(h.room.snapshot());
    await h.advance(10_000);
    expect(ada.session.getSnapshot().phase).toBe('live');
    expect(ada.editor() === old).toBe(false);
    const after = () => ada.tab.sockets.slice(sockets).flatMap((socket) => socket.conn.framesOf(5));
    expect(after()).toEqual([]);

    ada.select(3);
    await h.advance(200);
    expect(after().length).toBeGreaterThan(0);
  });
});
