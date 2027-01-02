// Drive's New menu offers no import.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  PersonaSwitcher,
  TAYLOR_ID,
  driveRuntime,
  mountDrive,
  resetDemo,
  switchToUser,
} from '../../drive/__tests__/demoDriveHarness';
import { SHEET_CHOICE_KEY, setSheetEditorOn } from '../../docs/liveEditor';

const WORD_ITEM = /Import a Word document/;
const CSV_ITEM = /Import a CSV file/;
const SERVER = { capabilities: ['workspace', 'office.import'], migrated: ['workspace'] };

afterEach(() => {
  cleanup();
  localStorage.removeItem(SHEET_CHOICE_KEY);
  resetDemo();
});

async function openNew() {
  await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
  await screen.findByRole('menuitem', { name: /Upload files/ });
}

describe('the import items of the New menu', () => {
  it('offers no import as shipped, whatever is chosen, and keeps Upload files', async () => {
    setSheetEditorOn(true);
    mountDrive(driveRuntime([]), {
      access: { capabilities: [...SERVER.capabilities, 'docs.versions'], migrated: ['workspace', 'docs.versions'] },
    });
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();
    expect(screen.queryByRole('menuitem', { name: WORD_ITEM }) === null).toBe(true);
    expect(screen.queryByRole('menuitem', { name: CSV_ITEM }) === null).toBe(true);
    expect(screen.getByRole('menuitem', { name: /Upload files/ })).toBeTruthy();
  });

  it('a server without the capability has no item, in a hybrid build too', async () => {
    for (const hybrid of [false, true]) {
      mountDrive(driveRuntime([]), { access: { capabilities: ['workspace'], migrated: ['workspace'], hybrid } });
      await screen.findByText('Q4 Product Launch Plan');
      await openNew();
      expect(screen.queryByRole('menuitem', { name: WORD_ITEM }) === null).toBe(true);
      cleanup();
    }
  });

  it('a guest in My Drive has no item', async () => {
    // One creatable kind keeps the menu there for a guest, who may not upload into My Drive.
    mountDrive(driveRuntime([]), {
      access: { capabilities: [...SERVER.capabilities, 'workspace.form'], migrated: ['workspace', 'workspace.form'] },
      extra: <PersonaSwitcher />,
    });
    await act(async () => switchToUser!(TAYLOR_ID));
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    await screen.findByRole('menuitem', { name: 'Form' });

    expect(screen.queryByRole('menuitem', { name: WORD_ITEM }) === null).toBe(true);
    expect(screen.queryByRole('menuitem', { name: CSV_ITEM }) === null).toBe(true);
  });

  it('offers no CSV file on a server without a door to an open sheet, whatever is chosen', async () => {
    setSheetEditorOn(true);
    mountDrive(driveRuntime([]), { access: SERVER });
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();
    expect(screen.queryByRole('menuitem', { name: CSV_ITEM }) === null).toBe(true);
  });
});
