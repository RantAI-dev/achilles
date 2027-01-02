// Who gets the header's "Version history" button, and the panel it opens (plan rules P1 to P3, P11).
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { PHONE_QUERY } from '../../../../lib/phone';
import { setOpenedShareLink } from '../../shareLinkOpened';
import {
  ALEX_ID,
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

const LAUNCH_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const ONBOARDING_ID = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const DECK_ID = '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af';
const DETAIL = `/v1/workspace/assets/${LAUNCH_ID}`;
const REFUSED = 'Only editors can see the version history.';
const DOCS_DOOR = ['workspace', 'workspace.doc'];

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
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

/** Changes what the server says about the launch plan's access. */
function access(change: () => Partial<AssetResponse['access']> | null, also?: DemoRewrite): DemoRewrite {
  return (req, body) => {
    const next = also ? also(req, body) : body;
    const changed = change();
    if (req.method !== 'GET' || req.path !== DETAIL || !changed) return next;
    const asset = next as AssetResponse;
    return { ...asset, access: { ...asset.access, ...changed } };
  };
}

function open(rewrite?: DemoRewrite, options: Parameters<typeof mountDrive>[1] = {}) {
  const recorded: RecordedRequest[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher />, client, ...options });
  act(() => openWorkspaceAsset!(LAUNCH_ID));
  const reread = () => act(() => client.invalidateQueries());
  return { recorded, reread };
}

const header = () => screen.findByRole('button', { name: 'Share' });
/** The header and the Docs prototype each render the title. */
const title = () => screen.findAllByRole('heading', { level: 1, name: 'Q4 Product Launch Plan' });
const button = () => screen.queryByRole('button', { name: 'Version history' });
const panel = () => screen.queryByRole('dialog', { name: 'Version history' });

async function openPanel(): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
  await screen.findByRole('dialog', { name: 'Version history' });
}

describe('the Version history button', () => {
  it('is not there for a document, and no panel opens', async () => {
    open();
    await header();
    await title();
    expect(button() === null).toBe(true);
    expect(panel() === null).toBe(true);
  });

  it('is there for an editor and opens the history, with the prototype note above the saved text', async () => {
    open();
    await header();
    await openPanel();
    expect((await screen.findByRole('note', {}, { timeout: 4000 })).textContent).toContain('This is the saved document.');
    expect(screen.getByRole('list', { name: 'Versions' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(panel() === null).toBe(true));
    await waitFor(() => expect(document.activeElement === button()).toBe(true));
  }, 20000);

  it.each([
    ['a viewer', { role: 'viewer', canRename: false }],
    ['a commenter', { role: 'commenter', canRename: false }],
    ['an owner who may not edit in a Space', { role: 'owner', canRename: false }],
  ] as const)('is not there for %s', async (_who, rights) => {
    open(access(() => rights));
    await title();
    expect(button() === null).toBe(true);
  }, 20000);

  it('is not raised by a share link', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, access(() => ({ role: 'viewer', canRename: false }))), {
      extra: <PersonaSwitcher />,
    });
    const res = await (await import('../../../../api/demoRuntime')).demoRuntime!.fetch(DETAIL);
    const asset = (await res.json()) as AssetResponse;
    act(() => {
      setOpenedShareLink({ linkId: 'l1', assetId: LAUNCH_ID, asset, linkRole: 'editor', expiresAt: null, epoch: 0, userId: ALEX_ID });
      openWorkspaceAsset!(LAUNCH_ID);
    });
    await title();
    await waitFor(() => expect(recorded.some((req) => req.path === DETAIL)).toBe(true));
    await waitFor(() => expect(screen.queryByText('Read-only') === null).toBe(true));
    expect(button() === null).toBe(true);
  }, 20000);

  it('goes away when a later read is refused, though a share link keeps the file open', async () => {
    let refuse = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (refuse && req.method === 'GET' && req.path === DETAIL) {
        throw new ApiError({ status: 403, code: 'permission_denied', message: 'm' });
      }
      return body;
    };
    const { reread } = open(rewrite);
    await header();
    const res = await (await import('../../../../api/demoRuntime')).demoRuntime!.fetch(DETAIL);
    const asset = (await res.json()) as AssetResponse;
    act(() =>
      setOpenedShareLink({ linkId: 'l1', assetId: LAUNCH_ID, asset, linkRole: 'editor', expiresAt: null, epoch: 0, userId: ALEX_ID }),
    );
    expect(button() !== null).toBe(true);
    refuse = true;
    await reread();
    await waitFor(() => expect(button() === null).toBe(true));
    expect((await title()).length).toBeGreaterThan(0);
  }, 20000);

  it('is only for a Doc', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    act(() => openWorkspaceAsset!(DECK_ID));
    await header();
    expect(button() === null).toBe(true);
  }, 20000);

  it('needs the docs.versions feature', async () => {
    open(undefined, { access: { capabilities: DOCS_DOOR, migrated: DOCS_DOOR } });
    await header();
    expect(button() === null).toBe(true);
  }, 20000);

  it('is there on a server door that has docs.versions', async () => {
    const keys = [...DOCS_DOOR, 'docs.versions'];
    open(undefined, { access: { capabilities: keys, migrated: keys } });
    await header();
    expect(button() !== null).toBe(true);
  }, 20000);
});

describe('the open panel', () => {
  it('closes when the right to edit is lost', async () => {
    let lost = false;
    const { reread } = open(access(() => (lost ? { canRename: false } : null)));
    await openPanel();
    lost = true;
    await reread();
    await waitFor(() => expect(panel() === null).toBe(true));
    expect(button() === null).toBe(true);
  }, 20000);

  it('keeps the refusal on screen while the header drops the button', async () => {
    let lost = false;
    const rewrite = access(
      () => (lost ? { canRename: false } : null),
      (req, body) => {
        if (lost && req.method === 'GET' && req.path.startsWith(`/v1/crdt/${LAUNCH_ID}/versions`)) {
          throw new ApiError({ status: 403, code: 'permission_denied', message: 'm' });
        }
        return body;
      },
    );
    const { recorded } = open(rewrite);
    await header();
    lost = true;
    const reads = () => recorded.filter((req) => req.path === DETAIL).length;
    const before = reads();
    await openPanel();
    expect(await screen.findByText(REFUSED)).toBeTruthy();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(button() === null).toBe(true));
    expect(screen.getByText(REFUSED)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(panel() === null).toBe(true));
    // The button that opened it is gone, so its neighbour takes the focus.
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^(Star|Unstar) file$|^Link to Project$/));
  }, 20000);

  it('closes when another file is opened, and does not come back with the first', async () => {
    open();
    await openPanel();
    act(() => openWorkspaceAsset!(ONBOARDING_ID));
    await waitFor(() => expect(panel() === null).toBe(true));
    act(() => openWorkspaceAsset!(LAUNCH_ID));
    await header();
    expect(panel() === null).toBe(true);
  }, 20000);
});

describe('on a phone', () => {
  it('folds the header actions into More actions, and gives focus back to it', async () => {
    setPhone();
    open();
    const more = await screen.findByRole('button', { name: 'More actions' });
    expect(button() === null).toBe(true);
    for (const name of ['Link to Project', 'Move to Space', 'Move to Trash']) {
      expect(screen.queryByRole('button', { name }) === null).toBe(true);
    }
    expect(screen.getByRole('button', { name: /star file$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Share' })).toBeTruthy();

    await userEvent.click(more);
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Version history',
      'Link to Project',
      'Move to Space',
      'Move to Trash',
    ]);
    await userEvent.click(items[0]);
    await screen.findByRole('dialog', { name: 'Version history' });
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(panel() === null).toBe(true));
    await waitFor(() => expect(document.activeElement === more).toBe(true));
  }, 20000);
});
