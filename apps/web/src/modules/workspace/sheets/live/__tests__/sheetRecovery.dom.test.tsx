// Work that does not reach the server comes back as lines of cells, whoever opened the session.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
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
import { useGridSize } from '../../screen/__tests__/support/mount';
import { ALEX_ID, BUDGET_ID, BUDGET_TITLE, click, key, opened, settle, write } from './sheetHarness';

useGridSize(beforeAll, afterAll);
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
