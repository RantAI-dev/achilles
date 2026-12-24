// A document on the server's socket gets a filter only from a server that knows filters: an older
// one refuses the key and closes the connection.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { fireEvent, screen, within } from '@testing-library/react';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import type { SheetModel } from '../../model/types';
import { at } from '../../screen/__tests__/support/mount';
import { click, input, key, opened, root, settle, stored, useSheetBrowser, type SheetScreenOptions } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);
afterEach(() => resetDemo());

const SERVER = ['workspace', 'docs.versions'];
const ALL = [...SERVER, 'sheets.filter'];

const offered = async (mount?: SheetScreenOptions['mount']) => {
  await opened({ mount });
  within(root()).getByRole('toolbar', { name: 'Cell formatting' });
  return within(root()).queryByRole('button', { name: 'Filter' }) !== null;
};

describe('the filter button of the sheet screen', () => {
  it('is there in the demo', async () => {
    expect(await offered()).toBe(true);
  });

  it('is there on a server that announces filters', async () => {
    expect(await offered({ access: { capabilities: ALL, migrated: ALL } })).toBe(true);
  });

  it('is not there on a server that does not announce them', async () => {
    expect(await offered({ access: { capabilities: SERVER, migrated: ALL } })).toBe(false);
  });

  it('is not there beside the demo either, while the sheet is on a server that does not announce them', async () => {
    expect(await offered({ access: { capabilities: SERVER, migrated: ALL, hybrid: true } })).toBe(false);
  });
});

/** A filter that hides a row, written before anybody joins: what every way of writing one could change. */
const filtered = (model: SheetModel) => {
  const [sheet] = model.raw.order;
  model.actions.setCells(sheet, [[1, 1, 'Cost'], [2, 1, 'Rent'], [3, 1, 'Travel']]);
  model.actions.setFilter(sheet, { top: 1, left: 1, bottom: 3, right: 1 }, false);
  model.actions.setFilterColumn(sheet, 1, { hide: ['Rent'] });
};

/** Every way to the filter that a person has, and what each of them showed. */
async function tried(capabilities: string[]) {
  const doc = await opened({ fill: filtered, mount: { access: { capabilities, migrated: ALL, hybrid: true } } });
  const held = () => stored(doc, (model) => model.raw.sheets.get(model.raw.order[0])!.filter);
  const before = JSON.stringify(held());
  const surface = input().parentElement as HTMLElement;
  const menu = () => screen.queryByRole('dialog', { name: 'Filter column A' }) !== null;
  const button = (name: string) => within(root()).queryByRole('button', { name }) !== null;
  const found = { toolbar: button('Filter'), clear: button('Clear filter'), keys: false, pointer: false, entries: [] as string[] };

  click(1, 1);
  key('ArrowDown', { altKey: true });
  await settle(doc);
  found.keys = menu();
  if (found.keys) fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await settle(doc);

  // The button in the header cell stands at its right end.
  const point = { clientX: at(1, 1).clientX + 40, clientY: at(1, 1).clientY, button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, point);
  fireEvent.pointerUp(surface, point);
  await settle(doc);
  found.pointer = menu();
  if (found.pointer) fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await settle(doc);

  fireEvent.contextMenu(surface, { clientX: at(1, 1).clientX, clientY: 12 });
  await settle(doc);
  found.entries = screen.queryAllByRole('menuitem').flatMap((item) => (/filter/i.test(item.textContent ?? '') ? [item.textContent!] : []));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await settle(doc);

  click(1, 1);
  key('L', { code: 'KeyL', ctrlKey: true, shiftKey: true });
  await settle(doc, 180);
  return { ...found, written: JSON.stringify(held()) !== before };
}

describe('a filter that is there already', () => {
  it('cannot be written by any entry, key or button while the route is not the server’s', async () => {
    expect(await tried(SERVER)).toEqual({ toolbar: false, clear: false, keys: false, pointer: false, entries: [], written: false });
  }, 20000);

  // The same steps reach it where it may be written, so the test above looks in the right places.
  it('can be written by them on a server that announces filters', async () => {
    expect(await tried(ALL)).toEqual({ toolbar: true, clear: true, keys: true, pointer: true, entries: [], written: true });
  }, 20000);
});
