// What a screen calls its sheets is asked for only while that screen is there.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { act, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import { openWorkspaceAsset, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { LAUNCH_ID } from '../../../docs/__tests__/screenHarness';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import { createSheetText as failedText } from '../failedSheetText';
import { linesText, nameSheetsAs, sheetOpenOptions } from '../sheetSessions';
import * as sheetText from '../sheetText';
import { BUDGET_ID, opened, root, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);
afterEach(() => resetDemo());

/** The line unsaved work of A1 gives back, read now. */
function line(assetId: string): { sheet: string; read: () => string } {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, SHEET_SEED);
  const model = createSheetModel(doc, { editable: () => true });
  const sheet = model.raw.order[0];
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  void model.actions.setCells(sheet, [[1, 1, 'Rent']]);
  model.destroy();
  return { sheet, read: () => linesText(sheetOpenOptions(assetId).touched!(doc, updates)) };
}

describe('the names a screen shows its sheets by', () => {
  it('are used until that screen takes them back, and no later screen loses its own', () => {
    const { sheet, read } = line('asset-names');
    const stored = read();
    const first = nameSheetsAs('asset-names', () => new Map([[sheet, 'First']]));
    expect(read()).toBe('First!A1: Rent');
    const second = nameSheetsAs('asset-names', () => new Map([[sheet, 'Second']]));
    first();
    expect(read()).toBe('Second!A1: Rent');
    second();
    expect(read()).toBe(stored);
  });

  it('are not asked of a screen that has gone', async () => {
    const { sheet, read } = line(BUDGET_ID);
    const stored = read();
    // Held first: the spy replaces the export the stand-in is reached by too.
    const real = failedText;
    const made = spyOn(sheetText, 'createSheetText').mockImplementation(() => ({
      ...real(),
      shownNames: () => new Map([[sheet, 'On screen']]),
    }));
    try {
      await opened();
      expect(read()).toBe('On screen!A1: Rent');
      act(() => openWorkspaceAsset!(LAUNCH_ID));
      await waitFor(() => expect(root() === null).toBe(true));
      expect(read()).toBe(stored);
    } finally {
      made.mockRestore();
    }
  }, 20000);
});
