// "Download this sheet as CSV" on the sheet screen: who has it, what goes before the request, and
// what is left alone when it fails or the screen closes.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../../../../api/errors';
import type { TransportRequest } from '../../../../../api/http';
import type { Screen } from '../../../docs/__tests__/screenHarness';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { HOLDS_HIDDEN, NOT_SAVED } from '../../export/csvDownload';
import {
  ALEX_ID,
  BUDGET_ID,
  click,
  input,
  opened,
  root,
  settle,
  storedCell,
  type,
  useSheetBrowser,
  type SheetScreenOptions,
} from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);

const PATH = `/v1/sheets/${BUDGET_ID}/exports`;
const URL_GIVEN = 'https://storage.test/export-1';
const ENTRY = 'Download this sheet as CSV';
const BUSY = 'Preparing the CSV file…';
const OLD = 'Use the old screen';
const SERVER = ['workspace', 'docs.versions'];

/** What the page was asked to open. */
const opens: { href: string; download: string }[] = [];
let clicks: { mockRestore(): void };
beforeAll(() => {
  clicks = spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    opens.push({ href: this.href, download: this.download });
  });
});
afterAll(() => clicks.mockRestore());
afterEach(() => {
  opens.length = 0;
  resetDemo();
});

interface Exports {
  asked: TransportRequest[];
  /** The next request fails with this. */
  refuse: ApiError | null;
  /** While set, the answer is held until `answer` is called. */
  hold: boolean;
  answer(): void;
}

async function sheet(options: SheetScreenOptions & { capability?: boolean } = {}): Promise<{ doc: Screen; exports: Exports }> {
  const { capability = true, ...rest } = options;
  const exports: Exports = { asked: [], refuse: null, hold: false, answer: () => {} };
  const doc = await opened({
    mount: { access: { capabilities: capability ? [...SERVER, 'sheets.export'] : SERVER, migrated: SERVER } },
    script: async (req, pass) => {
      if (req.path !== PATH) return pass();
      exports.asked.push(req);
      if (exports.hold) await new Promise<void>((resolve) => (exports.answer = resolve));
      if (exports.refuse) throw exports.refuse;
      return { id: 'e1', format: 'csv', filename: 'Budget - Sheet1.csv', url: URL_GIVEN, urlExpiresAt: '' };
    },
    ...rest,
  });
  return { doc, exports };
}

const options = () => screen.getByRole('button', { name: 'Editor options' });
const openMenu = async () => {
  await userEvent.click(options());
  await screen.findByRole('menu');
};
const entry = (name = ENTRY) => screen.queryByRole('menuitem', { name });
const download = async () => {
  await openMenu();
  await userEvent.click(entry()!);
  await waitFor(() => expect(screen.queryByRole('menu') === null).toBe(true));
};
const alerts = () => within(root()).queryAllByRole('alert').map((each) => each.textContent);
const focused = () => waitFor(() => expect(document.activeElement === options()).toBe(true));
const half = (value: string) => {
  click(2, 2);
  type(value);
};

describe('the menu entry', () => {
  it('sits above the old screen, with a line between', async () => {
    await sheet();
    await openMenu();
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual([ENTRY, OLD]);
    expect(entry()!.nextElementSibling?.getAttribute('role')).toBe('separator');
  }, 20000);

  it('is not there without the capability', async () => {
    await sheet({ capability: false });
    await openMenu();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([OLD]);
    expect(within(screen.getByRole('menu')).queryByRole('separator') === null).toBe(true);
  }, 20000);

  it('is not there on the demo door', async () => {
    await opened();
    await openMenu();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([OLD]);
  }, 20000);
});

describe('a download', () => {
  it('writes the open cell, waits for the server, asks, and opens the file', async () => {
    const { doc, exports } = await sheet();
    half('Travel');
    doc.h.room.holdAcks();
    await download();
    await settle(doc);
    expect(exports.asked).toEqual([]);
    expect(opens).toEqual([]);
    act(() => doc.h.room.releaseAcks());
    await settle(doc);
    await waitFor(() => expect(opens).toEqual([{ href: URL_GIVEN, download: 'Budget - Sheet1.csv' }]));
    expect(storedCell(doc, 2, 2)).toBe('Travel');
    expect(exports.asked.map((req) => [req.method, req.body])).toEqual([['POST', { format: 'csv', sheetId: expect.any(String) }]]);
    expect((exports.asked[0].body as { sheetId: string }).sheetId).not.toBe('');
    await focused();
    expect(alerts()).toEqual([]);
  }, 20000);

  it.each([
    ['says that the file holds the rows the filter hides', ['Rent'], [HOLDS_HIDDEN]],
    ['says nothing where the filter of the sheet hides no row', [], []],
  ])('%s', async (_what, hide, said) => {
    const { doc } = await sheet({
      fill: (model) => {
        const [id] = model.raw.order;
        model.actions.setCells(id, [[1, 1, 'Cost'], [2, 1, 'Rent'], [3, 1, 'Travel']]);
        model.actions.setFilter(id, { top: 1, left: 1, bottom: 3, right: 1 }, false);
        if (hide.length) model.actions.setFilterColumn(id, 1, { hide });
      },
    });
    await download();
    await settle(doc);
    await waitFor(() => expect(opens.length).toBe(1));
    await settle(doc);
    expect(alerts()).toEqual(said.map((text) => expect.stringContaining(text)));
  }, 20000);

  it('is one at a time, and says that it is under way', async () => {
    const { doc, exports } = await sheet();
    exports.hold = true;
    await download();
    await focused();
    await openMenu();
    expect(entry() === null).toBe(true);
    expect(entry(BUSY)!.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(entry(BUSY)!);
    await settle(doc);
    expect(exports.asked.length).toBe(1);
    await userEvent.keyboard('{Escape}');
    act(() => exports.answer());
    await waitFor(() => expect(opens.length).toBe(1));
    await openMenu();
    expect(entry() !== null).toBe(true);
    expect(entry()!.getAttribute('aria-disabled')).not.toBe('true');
  }, 20000);

  it('takes the sheet that was open at the click', async () => {
    const { doc, exports } = await sheet({ fill: (model) => void model.oneStep().addSheet('Second') });
    const tab = (name: string) => within(root()).getByRole('tab', { name });
    await userEvent.click(tab('Second'));
    half('Travel');
    doc.h.room.holdAcks();
    await download();
    await userEvent.click(tab('Sheet1'));
    act(() => doc.h.room.releaseAcks());
    await settle(doc);
    await waitFor(() => expect(exports.asked.length).toBe(1));
    const { sheetId } = exports.asked[0].body as { sheetId: string };
    await userEvent.click(tab('Second'));
    await download();
    await waitFor(() => expect(exports.asked.length).toBe(2));
    expect((exports.asked[1].body as { sheetId: string }).sheetId).toBe(sheetId);
  }, 20000);

  it.each(['viewer', 'commenter'] as const)('is there for a %s too', async (role) => {
    const { doc, exports } = await sheet();
    act(() => doc.h.room.setRole(ALEX_ID, role));
    await settle(doc, 180);
    await download();
    await waitFor(() => expect(opens.length).toBe(1));
    expect(exports.asked.length).toBe(1);
  }, 20000);

  it('does nothing over a cell that cannot be written, and goes back to the grid', async () => {
    const { doc, exports } = await sheet();
    half('x'.repeat(40_000));
    await download();
    await settle(doc);
    await waitFor(() => expect(document.activeElement === input()).toBe(true));
    expect(alerts()).toEqual(['This text is too long for one cell']);
    expect(exports.asked).toEqual([]);
    await openMenu();
    expect(entry() !== null).toBe(true);
  }, 20000);

  it('says that the changes are not saved when the browser is offline', async () => {
    const { doc, exports } = await sheet();
    half('Travel');
    act(() => doc.tab.setOnline(false));
    await download();
    await waitFor(() => expect(alerts()).toEqual([NOT_SAVED]));
    await focused();
    expect(exports.asked).toEqual([]);
    expect(opens).toEqual([]);
  }, 20000);

  it('says what to do when the request is refused, without the server text', async () => {
    const { exports } = await sheet();
    exports.refuse = new ApiError({ status: 413, code: 'x', message: 'SERVER TEXT' });
    await download();
    await waitFor(() =>
      expect(alerts()).toEqual(['This sheet is too large to download as CSV, so move part of it to another sheet and try again.']),
    );
    await focused();
    expect(root().textContent).not.toContain('SERVER TEXT');
    expect(opens).toEqual([]);
    await userEvent.click(within(root()).getByRole('button', { name: 'Dismiss' }));
    expect(alerts()).toEqual([]);
    await waitFor(() => expect(document.activeElement === input()).toBe(true));
  }, 20000);

  it('takes the last message away when it is started again', async () => {
    const { exports } = await sheet();
    exports.refuse = new ApiError({ status: 503, code: 'x', message: 'm', retryAfterSeconds: 5 });
    await download();
    await waitFor(() => expect(alerts()).toEqual(['The server is busy, so try again in 5 seconds.']));
    exports.refuse = null;
    await download();
    await waitFor(() => expect(opens.length).toBe(1));
    expect(alerts()).toEqual([]);
  }, 20000);
});

describe('the screen closed meanwhile', () => {
  const oldScreen = async () => {
    await openMenu();
    await userEvent.click(entry(OLD)!);
    await waitFor(() => expect(root() === null).toBe(true));
  };

  it('asks for nothing when it was still waiting', async () => {
    const { doc, exports } = await sheet();
    half('Travel');
    doc.h.room.holdAcks();
    await download();
    await oldScreen();
    act(() => doc.h.room.releaseAcks());
    await settle(doc);
    expect(exports.asked).toEqual([]);
    expect(opens).toEqual([]);
  }, 20000);

  it('aborts the request and opens nothing', async () => {
    const { doc, exports } = await sheet();
    exports.hold = true;
    await download();
    await waitFor(() => expect(exports.asked.length).toBe(1));
    expect(exports.asked[0].signal!.aborted).toBe(false);
    await oldScreen();
    expect(exports.asked[0].signal!.aborted).toBe(true);
    act(() => exports.answer());
    await settle(doc);
    expect(opens).toEqual([]);
  }, 20000);
});
