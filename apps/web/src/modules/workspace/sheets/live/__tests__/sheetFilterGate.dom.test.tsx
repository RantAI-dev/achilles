// A document on the server's socket gets a filter only from a server that knows filters: an older
// one refuses the key and closes the connection.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { within } from '@testing-library/react';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { opened, root, useSheetBrowser, type SheetScreenOptions } from './sheetHarness';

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
