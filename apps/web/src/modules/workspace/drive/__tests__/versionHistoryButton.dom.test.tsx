// Who gets the header's "Version history" button: nobody, for a closed kind.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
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
const DECK_ID = '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af';
const DETAIL = `/v1/workspace/assets/${LAUNCH_ID}`;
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

describe('the Version history button', () => {
  it('is not there for a document, and no panel opens', async () => {
    open();
    await header();
    await title();
    expect(button() === null).toBe(true);
    expect(panel() === null).toBe(true);
  });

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

  it('is not there on a server door that has docs.versions', async () => {
    const keys = [...DOCS_DOOR, 'docs.versions'];
    open(undefined, { access: { capabilities: keys, migrated: keys } });
    await header();
    expect(button() === null).toBe(true);
    expect(panel() === null).toBe(true);
  }, 20000);
});

describe('on a phone', () => {
  it('folds the header actions into More actions, with no Version history in it', async () => {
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
    expect(items.map((item) => item.textContent)).toEqual(['Link to Project', 'Move to Space', 'Move to Trash']);
    expect(panel() === null).toBe(true);
  }, 20000);
});
