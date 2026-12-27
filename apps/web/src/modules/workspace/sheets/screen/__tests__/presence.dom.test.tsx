import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { PeerAwareness } from '../../../../../lib/docSync/types';
import { createSheetModel } from '../../model/sheetModel';
import * as Y from 'yjs';
import { SHEET_SEED } from '../../model/seed';
import { Controller } from '../controller';
import { gridPeers, readPresence } from '../sheetPresence';
import { usePresence } from '../usePresence';
import { mount, person, room, useGridSize, type Mounted } from './support/mount';
import { StandInText } from './support/standInText';

useGridSize(beforeAll, afterAll);

function seeded() {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, SHEET_SEED);
  const model = createSheetModel(doc, { editable: () => true });
  const sheet = model.raw.order[0];
  const view = model.view(sheet);
  const ids = (row: number, col: number) => [view.rowAt(row)!, view.colAt(col)!] as const;
  return { model, sheet, view, ids };
}

const peer = (state: unknown, more: Partial<PeerAwareness> = {}): PeerAwareness => ({
  connId: 'c1',
  userId: 'grace',
  displayName: 'Grace',
  role: 'editor',
  state: state as PeerAwareness['state'],
  ...more,
});

describe('what arrives from others', () => {
  const { sheet, view, ids } = seeded();
  const good = { v: 1, sheet, active: ids(2, 2), area: [...ids(2, 2), ...ids(4, 3)] };

  test('is drawn where its ids are, in a tone of the person', () => {
    const [drawn] = gridPeers([readPresence(peer(good))!], view);
    expect(drawn).toMatchObject({ id: 'c1', name: 'Grace', active: { row: 2, col: 2 }, area: { top: 2, left: 2, bottom: 4, right: 3 } });
    expect(drawn.tone).toBeGreaterThanOrEqual(0);
    const again = gridPeers([readPresence(peer({ ...good, tone: 99, color: 'red' }))!], view);
    expect(again[0].tone).toBe(drawn.tone);
  });

  test('is dropped when any field does not fit', () => {
    const bad = [
      null,
      'text',
      [],
      {},
      { ...good, v: 2 },
      { ...good, v: '1' },
      { ...good, sheet: 7 },
      { ...good, sheet: 'x'.repeat(400) },
      { ...good, active: undefined },
      { ...good, active: 'ab' },
      { ...good, active: [good.active[0]] },
      { ...good, active: [1, 2] },
      { ...good, active: [good.active[0], '<img>'] },
      { ...good, area: good.area.slice(1) },
      { ...good, area: [...good.area, 'x'] },
      { ...good, area: [null, null, null, null] },
    ];
    expect(bad.filter((state) => readPresence(peer(state)) !== null)).toEqual([]);
  });

  test('is dropped when who sent it is not told in text', () => {
    const odd = [{ connId: 7 }, { userId: { id: 'grace' } }, { userId: undefined }, { displayName: null }, { displayName: ['Grace'] }];
    expect(odd.filter((more) => readPresence(peer(good, more as unknown as Partial<PeerAwareness>)) !== null)).toEqual([]);
  });

  test('keeps only the start of a very long name', () => {
    const name = readPresence(peer(good, { displayName: '😀'.repeat(500) }))!.name;
    expect([...name]).toEqual([...'😀'.repeat(80)]);
  });

  test('is not drawn on ids the sheet does not have, or on another sheet', () => {
    const gone = readPresence(peer({ ...good, active: ['nosuchrow', good.active[1]] }))!;
    const elsewhere = readPresence(peer({ ...good, sheet: 'other' }))!;
    expect(gridPeers([gone, elsewhere], view)).toEqual([]);
  });
});

const tabText = (ui: Mounted) => ui.getByRole('tab', { name: /Sheet1/ }).textContent;

describe('presence in the editor', () => {
  test('tells the others where this person is, and nothing more', async () => {
    const given = room();
    const grace = await person(given.h, 'grace');
    const heard: PeerAwareness[] = [];
    grace.session.onAwareness((p) => heard.push(p));
    const ui = await mount(given);
    ui.click(2, 3);
    await act(() => ui.h.advance(200));
    await ui.settle();
    const state = heard.at(-1)!.state!;
    expect(Object.keys(state).sort()).toEqual(['active', 'area', 'sheet', 'v']);
    const read = readPresence(heard.at(-1)!)!;
    const [drawn] = ui.serverModel((model) => gridPeers([read], model.view(read.sheet)));
    expect(drawn.active).toEqual({ row: 2, col: 3 });
    ui.unmount();
    await act(() => given.h.settle());
    expect(heard.at(-1)!.state).toBeNull();
  });

  test('shows on the tabs who is there, once for each of their windows', async () => {
    const ui = await mount();
    const { sheet, ids } = seeded();
    const state = { v: 1, sheet: ui.serverModel((m) => m.raw.order[0]), active: ids(1, 1), area: [...ids(1, 1), ...ids(1, 1)] };
    expect(sheet).toBe(state.sheet);
    const say = async (more: Partial<PeerAwareness>, sent: unknown = state) => {
      await act(() => void ui.h.room.awareness(peer(sent, more)));
      await ui.settle();
    };
    await say({});
    expect(tabText(ui)).toBe('Sheet1Grace is here');
    await say({ connId: 'c2' });
    expect(ui.getAllByTitle('Grace')).toHaveLength(2);
    await say({ connId: 'c2' }, { v: 9 });
    await say({ connId: 'c1' }, null);
    expect(tabText(ui)).toBe('Sheet1');
  });

  test('asks for a new picture only when the place of a person changed', async () => {
    const given = room();
    const me = await person(given.h, 'ada');
    const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
    renderHook(() => usePresence(controller, me.session));
    let asked = 0;
    controller.signal.subscribe(() => (asked += 1));
    const { sheet: id, ids } = seeded();
    const state = { v: 1, sheet: id, active: ids(1, 1), area: [...ids(1, 1), ...ids(1, 1)] };
    const say = async (sent: unknown) => {
      await act(() => void given.h.room.awareness(peer(sent)));
      await act(() => given.h.settle());
    };

    await say(state);
    await say({ ...state, tone: 3 });
    await say({ ...state });
    expect(asked).toBe(1);
    await say({ ...state, active: ids(2, 2) });
    await say(null);
    await say(null);
    expect(asked).toBe(3);
  });

  test('forgets the others while the connection is down', async () => {
    const ui = await mount();
    const { ids } = seeded();
    const state = { v: 1, sheet: ui.serverModel((m) => m.raw.order[0]), active: ids(1, 1), area: [...ids(1, 1), ...ids(1, 1)] };
    await act(() => void ui.h.room.awareness(peer(state)));
    await ui.settle();
    expect(ui.queryAllByTitle('Grace')).toHaveLength(1);
    await act(() => void ui.me.tab.conn().end(1006));
    await ui.settle();
    expect(ui.queryAllByTitle('Grace')).toHaveLength(0);
  });
});
