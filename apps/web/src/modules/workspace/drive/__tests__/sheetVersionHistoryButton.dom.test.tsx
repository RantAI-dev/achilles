// Who gets "Version history" for a sheet, and the words the panel uses for one.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { PHONE_QUERY } from '../../../../lib/phone';
import { SHEET_CHOICE_KEY } from '../../docs/liveEditor';
import { BUDGET_ID, BUDGET_TITLE, useSheetBrowser } from '../../sheets/live/__tests__/sheetHarness';
import { driveRuntime, mountDrive, openWorkspaceAsset, PersonaSwitcher, resetDemo, type DemoRewrite } from './demoDriveHarness';

useSheetBrowser(beforeAll, afterAll);

const DETAIL = `/v1/workspace/assets/${BUDGET_ID}`;
const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  localStorage.clear();
  resetDemo();
});

function setPhone(): void {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY || query === '(width < 64rem)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
}

const patched = (patch: (asset: AssetResponse) => Partial<AssetResponse>): DemoRewrite => (req, body) =>
  req.method === 'GET' && req.path === DETAIL ? { ...(body as AssetResponse), ...patch(body as AssetResponse) } : body;

function open(rewrite?: DemoRewrite, chosen = true) {
  if (chosen) localStorage.setItem(SHEET_CHOICE_KEY, 'on');
  mountDrive(driveRuntime([], rewrite), { extra: <PersonaSwitcher /> });
  act(() => openWorkspaceAsset!(BUDGET_ID));
}

const title = () => screen.findAllByRole('heading', { level: 1, name: BUDGET_TITLE });
const button = () => screen.queryByRole('button', { name: 'Version history' });

describe('the Version history button of a sheet', () => {
  it('is not there for a sheet on the new sheet screen', async () => {
    open();
    await title();
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    expect(button() === null).toBe(true);
  });

  it('is there where the new sheet screen shows, and opens the versions of the sheet', async () => {
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }, { timeout: 8000 }));
    const panel = await screen.findByRole('dialog', { name: 'Version history' });
    expect(await within(panel).findByRole('button', { name: /Planned budget/ })).toBeTruthy();
  }, 30000);

  it('is not there on the old sheet screen', async () => {
    open(undefined, false);
    await title();
    expect(await screen.findByPlaceholderText(/Excel formula|Read-only cell/, {}, { timeout: 8000 })).toBeTruthy();
    expect(button() === null).toBe(true);
  }, 30000);

  it('is not there for a reader', async () => {
    open(patched((asset) => ({ access: { ...asset.access, role: 'viewer', canRename: false } })));
    await title();
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    expect(button() === null).toBe(true);
  }, 30000);

  it('is not there for a sheet in the trash', async () => {
    open(patched(() => ({ trashedAt: '2026-12-20T09:00:00.000Z', purgeAt: '2027-01-19T09:00:00.000Z' })));
    expect(await screen.findByRole('button', { name: /^Restore/ }, { timeout: 8000 })).toBeTruthy();
    expect(button() === null).toBe(true);
  }, 30000);

  it('is under More actions on a phone', async () => {
    setPhone();
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }, { timeout: 8000 }));
    const items = await screen.findAllByRole('menuitem');
    expect(items[0].textContent).toBe('Version history');
    await userEvent.click(items[0]);
    expect(await screen.findByRole('dialog', { name: 'Version history' })).toBeTruthy();
  }, 30000);
});

describe('the words of a sheet history', () => {
  it('says sheet where the history of a document says document', async () => {
    open((req, body) => {
      if (req.method === 'GET' && req.path.startsWith(`/v1/crdt/${BUDGET_ID}/versions`)) {
        throw new ApiError({ status: 404, code: 'not_found', message: 'm' });
      }
      return body;
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }, { timeout: 8000 }));
    expect(await screen.findByText('This sheet is not available any more.')).toBeTruthy();
  }, 30000);
});
