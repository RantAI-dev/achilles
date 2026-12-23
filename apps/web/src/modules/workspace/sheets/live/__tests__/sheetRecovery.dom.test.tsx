// Work that does not reach the server comes back as lines of cells, whoever opened the session.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import type { AppRuntime } from '../../../../../api/runtime';
import { RuntimeProvider, type RuntimeHandle } from '../../../../../api/RuntimeProvider';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import type { RecoveryCopy } from '../../../../../lib/docSync/types';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { useOwnRestore } from '../../../docs/docSessions';
import { driveRuntime, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import { ShownText } from '../../screen/__tests__/support/shownText';
import * as textFunctions from '../sheetText';
import { ALEX_ID, BUDGET_ID, BUDGET_TITLE, cell, click, input, key, nameBox, opened, settle, status, stored, type, write, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);
afterEach(() => resetDemo());

const linesOf = (copy: RecoveryCopy | null) =>
  (copy?.blocks ?? []).map((block) => (block.content ?? []).map((part) => (part as { text?: string }).text).join(''));

describe('the session of a sheet', () => {
  it('reads the unsent work of the screen as cells', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    write(1, 1, 'Rent');
    await settle(doc);
    const held = doc.sessions.open(ALEX_ID, BUDGET_ID, 'held');
    expect(linesOf(held.session.unsentCopy())).toEqual(['Sheet1!A1: Rent']);
    held.release();
  }, 20000);

  it('names a sheet in those lines as the screen shows it', async () => {
    const functions = spyOn(textFunctions, 'createSheetText').mockImplementation(() => new ShownText());
    try {
      const doc = await opened({
        fill: (model) => void model.actions.addSheet('Other'),
        before: (h) => {
          const sheets = [...h.room.doc.getMap<Y.Map<unknown>>('sheets').values()];
          sheets.find((sheet) => sheet.get('name') === 'Other')!.set('name', 'Sheet1');
        },
      });
      fireEvent.click(screen.getByRole('tab', { name: 'Sheet1 (2)' }));
      doc.h.room.holdAcks();
      write(1, 1, 'Rent');
      await settle(doc);
      const held = doc.sessions.open(ALEX_ID, BUDGET_ID, 'held');
      expect(linesOf(held.session.unsentCopy())).toEqual(['Sheet1 (2)!A1: Rent']);
      held.release();
    } finally {
      functions.mockRestore();
    }
  }, 20000);

  it('reads it so also when a restore from the history opened the session first', async () => {
    const h = new Harness({ lines: [] });
    Y.applyUpdate(h.room.doc, SHEET_SEED);
    const sessions = h.tab(ALEX_ID).sessions();
    const runtime: RuntimeHandle & Pick<AppRuntime, 'loadDocSessions'> = {
      router: driveRuntime([]).router,
      setActingUser: () => {},
      resetDemo: () => {},
      loadDocSessions: () => Promise.resolve(sessions),
    };
    let restore!: ReturnType<typeof useOwnRestore>;
    const Probe = () => {
      restore = useOwnRestore({ id: BUDGET_ID, title: BUDGET_TITLE, kind: 'sheet' }, true);
      return null;
    };
    render(
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <Probe />
        </AchillesProvider>
      </RuntimeProvider>,
    );
    act(() => restore.onRestoreStarted!());
    await waitFor(async () => {
      await act(() => h.settle());
      expect(h.room.joined().length).toBe(1);
    });

    // The screen that opens now shares this session, and its reader.
    const { session, release } = sessions.open(ALEX_ID, BUDGET_ID, BUDGET_TITLE);
    h.room.holdAcks();
    const model = createSheetModel(session.getSnapshot().doc!, { editable: () => true });
    act(() => void model.actions.setCells(model.raw.order[0], [[2, 1, 'Travel']]));
    await act(() => h.settle());
    expect(linesOf(session.unsentCopy())).toEqual(['Sheet1!A2: Travel']);
    model.destroy();
    release();
  }, 20000);
});

const clipboard: string[] = [];
const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function takeClipboard(): void {
  clipboard.length = 0;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void clipboard.push(text) },
  });
}

const dialog = () => screen.getByRole('dialog', { name: 'Unsaved changes' });
const closed = () => waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));

describe('unsaved work given back', () => {
  afterEach(() => {
    if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
    else delete (navigator as unknown as Record<string, unknown>).clipboard;
  });

  it('is one line for each cell, to copy, until the person is done', async () => {
    takeClipboard();
    const doc = await opened();
    doc.h.room.holdAcks();
    write(1, 1, 'Rent');
    write(2, 2, '1200');
    await settle(doc);
    doc.h.room.nextUpdate({ refuse: 4400 });
    write(3, 1, 'Travel');
    doc.h.room.releaseAcks();
    await settle(doc);

    const lines = within(dialog()).getAllByRole('listitem').map((item) => item.textContent);
    expect(lines).toEqual(['Sheet1!A3: Travel']);
    expect(dialog().textContent).toContain('These changes did not reach the sheet.');
    expect(dialog().textContent).not.toMatch(/\btext\b|\bblock\b|deletion/i);
    await userEvent.keyboard('{Escape}');
    expect(dialog()).toBeTruthy();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Copy cells' }));
    expect(clipboard).toEqual(['Sheet1!A3: Travel']);
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Done' }));
    await closed();
  }, 20000);

  it('says that changes may be missing where a deletion did not arrive', async () => {
    const doc = await opened({ fill: (model) => void model.actions.setCells(model.raw.order[0], [[1, 1, 'Old']]) });
    doc.h.room.nextUpdate({ refuse: 4400 });
    click(1, 1);
    key('Delete');
    await settle(doc);
    expect(dialog().textContent).toContain('Some changes may be missing.');
    expect(within(dialog()).queryByRole('button', { name: 'Copy cells' }) === null).toBe(true);
  }, 20000);

  it('says so when the lost change wrote no cell', async () => {
    const doc = await opened();
    doc.h.room.nextUpdate({ refuse: 4400 });
    fireEvent.click(screen.getByRole('button', { name: 'Add sheet' }));
    await settle(doc);
    expect(dialog().textContent).toContain('No cell content to copy.');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Done' }));
    await closed();
  }, 20000);
});

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });

describe('a refused change', () => {
  it.each([
    ['4400', 4400, undefined, 'Your last change could not be saved.'],
    ['4413', 4413, undefined, 'Your last change could not be saved.'],
    ['1009', 1009, null, 'This change is too large to save.'],
  ] as const)('after %s opens the fresh copy on the same sheet and place', async (_name, code, error, words) => {
    const doc = await opened({ fill: (model) => void model.actions.addSheet('Plans') });
    fireEvent.click(tab('Plans'));
    doc.h.room.nextUpdate({ refuse: code, error });
    write(3, 3, 'Lost');
    await settle(doc, 180);

    expect(await screen.findByText(words, {}, { timeout: 8000 })).toBeTruthy();
    expect(within(dialog()).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Plans!C3: Lost']);
    expect(cell(3, 3)).toBe('');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Done' }));
    await closed();
    await userEvent.click(screen.getByRole('button', { name: 'Continue editing' }));
    await settle(doc, 180);

    await waitFor(() => expect(status()).toBe('Saved'), { timeout: 8000 });
    expect(tab('Plans').getAttribute('aria-selected')).toBe('true');
    expect(nameBox().value).toBe('C4');
    // Nothing of the refused change goes out again.
    expect(doc.h.room.last().updates()).toEqual([]);
    type('Kept');
    key('Enter');
    await settle(doc);
    expect(stored(doc, (model) => model.view(model.raw.order[1]).cellAt(4, 3))).toBe('Kept');
    expect(stored(doc, (model) => model.view(model.raw.order[1]).cellAt(3, 3))).toBeUndefined();
  }, 20000);

  it('ends a split action where it was refused', async () => {
    const many = Array.from({ length: 6000 }, (_, i) => [1 + (i % 1000), 1 + Math.floor(i / 1000), 1] as const);
    const doc = await opened({
      fill: (model) => {
        const sheet = model.raw.order[0];
        model.actions.setCells(sheet, many.slice(0, 3000));
        model.actions.setCells(sheet, many.slice(3000));
      },
    });
    // The corner selects every cell.
    fireEvent.pointerDown(input().parentElement as HTMLElement, { clientX: 10, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(input().parentElement as HTMLElement, { clientX: 10, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' });
    doc.h.room.nextUpdate({ refuse: 4413 });
    key('Delete');
    expect(screen.getByRole('progressbar', { name: 'Writing the change' })).toBeTruthy();
    await settle(doc, 180);
    await waitFor(() => expect(screen.queryByRole('progressbar') === null).toBe(true));

    await userEvent.click(within(dialog()).getByRole('button', { name: 'Done' }));
    await closed();
    await userEvent.click(screen.getByRole('button', { name: 'Continue editing' }));
    await settle(doc, 180);
    expect(doc.h.room.last().updates()).toEqual([]);
    expect(stored(doc, (model) => [model.view(model.raw.order[0]).cellAt(1, 1), model.view(model.raw.order[0]).cellAt(1000, 6)])).toEqual([1, 1]);
    expect(cell(1, 1)).toBe('1');
    expect(status()).toBe('Saved');
  }, 30000);
});
