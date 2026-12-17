// The review fixes for opening a share link, one test per point: the link's own role, the
// trash, an open ending too late, one Try again request, never trapped, the link's end by
// time and by missed frames, a forgotten why, an unopenable kind, unstarring, and the token
// leaving the mutation cache on refusal.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { PERSISTENCE_STORAGE_KEY } from '../../../../data/persistence';
import { resetShareLinkSession } from '../../shareLinkOpened';
import { ALEX_ID, JORDAN_ID, switchToUser, resetDemo, type DemoRewrite, type RecordedRequest } from './demoDriveHarness';
import {
  LINK_DOC,
  NOT_AVAILABLE,
  cacheText,
  createLinkedDoc,
  fakeWsTransport,
  findDisabledEditor,
  findDocHeadings,
  findEnabledEditor,
  gatedOpen,
  grantJordan,
  mountShareLink,
  removeJordanGrant,
  starAsJordan,
} from './shareLinkOpenHarness';

const CONNECTION_LOST = 'The connection was lost. Open the share link again to see the file.';
const opensOf = (recorded: RecordedRequest[]) =>
  recorded.filter((r) => r.method === 'POST' && r.path.endsWith('/share-links/open'));

afterEach(() => {
  cleanup();
  resetDemo();
  resetShareLinkSession();
  window.localStorage?.removeItem(PERSISTENCE_STORAGE_KEY);
});

describe('opening a share link: the review fixes', () => {
  it('1: a lowered or removed grant leaves only the link’s own role, and no Space name', async () => {
    const { assetId, token } = await createLinkedDoc('viewer');
    await grantJordan(assetId, 'editor');
    let mode: 'editor' | 'viewer' | 'refused' = 'editor';
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path.endsWith('/share-links/open')) {
        const opened = body as { asset: AssetResponse };
        return { ...opened, asset: { ...opened.asset, space: { id: '00637132-63b1-519f-89a2-5521e22275b6', name: 'Link space' } } };
      }
      if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${assetId}`) return body;
      if (mode === 'refused') throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      const one = body as AssetResponse;
      if (mode === 'viewer') {
        return { ...one, access: { ...one.access, role: 'viewer', canShare: false, canMove: false } };
      }
      return body;
    };
    const client = new QueryClient();
    mountShareLink(JORDAN_ID, token, [], rewrite, { client });
    // Jordan's own editor grant makes the file editable; the viewer link never did.
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await findEnabledEditor();

    mode = 'viewer';
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    await findDisabledEditor();
    expect(screen.queryAllByText('Read-only', { exact: true }).length).toBeGreaterThan(0);

    mode = 'refused';
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    await findDisabledEditor();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/Link space/)).toHaveLength(0);
  });

  it('2: a trashed file takes nothing from the link, and Share and Move stay the normal read’s', async () => {
    const { assetId, token } = await createLinkedDoc('editor');
    await grantJordan(assetId, 'viewer');
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${assetId}`) return body;
      const one = body as AssetResponse;
      return {
        ...one,
        trashedAt: '2026-11-11T08:30:00.000Z',
        access: { ...one.access, role: 'viewer', canShare: true, canMove: true },
      };
    };
    mountShareLink(JORDAN_ID, token, [], rewrite);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await findDisabledEditor();
    expect(screen.queryAllByRole('button', { name: 'Share' })).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Move to Space' })).toBeTruthy();
  });

  it('3: an open answering after a persona switch does nothing for the next person', async () => {
    const { token } = await createLinkedDoc('editor');
    const { rewrite, release } = gatedOpen();
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded, rewrite);
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(true)
    );
    await act(async () => {
      switchToUser!(ALEX_ID);
    });
    release();
    await waitFor(
      () => expect(screen.queryAllByRole('heading', { level: 1, name: 'Recent' }).length).toBeGreaterThan(0),
      { timeout: 3000 }
    );
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    await act(async () => {
      switchToUser!(JORDAN_ID);
    });
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: 'Recent' }).length).toBeGreaterThan(0)
    );
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    expect(opensOf(recorded)).toHaveLength(1);
  });

  it('4: Try again sends one request', async () => {
    const { token } = await createLinkedDoc();
    let failing = true;
    const recorded: RecordedRequest[] = [];
    const flaky: DemoRewrite = (req, body) => {
      if (failing && req.method === 'POST' && req.path.endsWith('/share-links/open')) {
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Boom.' });
      }
      return body;
    };
    mountShareLink(JORDAN_ID, token, recorded, flaky, {
      client: new QueryClient({ defaultOptions: { queries: { retryDelay: 10 } } }),
    });
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByRole('button', { name: 'Go to Workspace' })).toBeTruthy();
    const before = opensOf(recorded).length;
    failing = false;
    await userEvent.click(retry);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(opensOf(recorded)).toHaveLength(before + 1);
  });

  it('5: leaving the Workspace while opening drops the link for good', async () => {
    const { token } = await createLinkedDoc();
    const { rewrite, release } = gatedOpen();
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded, rewrite);
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(true)
    );
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(false)
    );
    await userEvent.click(screen.getAllByRole('button', { name: 'Workspace' })[0]!);
    expect(await screen.findByRole('heading', { level: 1, name: 'Recent' })).toBeTruthy();
    release();
    expect(opensOf(recorded)).toHaveLength(1);
    cleanup();

    // A Drive section chosen while opening drops it too.
    const second = gatedOpen();
    const recorded2: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded2, second.rewrite);
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(true)
    );
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(false)
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'My Drive' })).toBeTruthy();
    second.release();
    expect(opensOf(recorded2)).toHaveLength(1);
  });

  it('6: the link ends by time while its file is open', async () => {
    const expiresAt = new Date(Date.now() + 1200).toISOString();
    const { token } = await createLinkedDoc('viewer', 'members', { expiresAt });
    mountShareLink(JORDAN_ID, token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await waitFor(
      () => expect(screen.queryAllByText('This share link has expired.')).toHaveLength(1),
      { timeout: 4000 }
    );
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
  });

  it('7: missed frames end what the link gave, but the page’s first ready does not', async () => {
    const { token } = await createLinkedDoc('viewer');
    const fake = fakeWsTransport();
    mountShareLink(JORDAN_ID, token, [], undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    act(() => {
      fake.emit({ type: 'ready', userId: JORDAN_ID, orgId: 'org-1' });
    });
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
    act(() => {
      fake.emit({ type: 'ready', userId: JORDAN_ID, orgId: 'org-1' });
    });
    expect(await screen.findByText(CONNECTION_LOST)).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    cleanup();

    const second = await createLinkedDoc('viewer');
    const fake2 = fakeWsTransport();
    mountShareLink(JORDAN_ID, second.token, [], undefined, { ws: fake2.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    act(() => {
      fake2.emitResync();
    });
    expect(await screen.findByText(CONNECTION_LOST)).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
  });

  it('8: normal access keeping the file forgets why the link ended', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('viewer');
    await grantJordan(assetId, 'viewer');
    let refuse = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (refuse && req.method === 'GET' && req.path === `/v1/workspace/assets/${assetId}`) {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      }
      return body;
    };
    const fake = fakeWsTransport();
    const client = new QueryClient();
    mountShareLink(JORDAN_ID, token, [], rewrite, { ws: fake.ws, client });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-revoked', type: 'share_link.revoked', data: { shareLinkId: linkId, assetId, reason: 'revoked' } },
      });
    });
    // Normal access keeps the file open past the link's end.
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
    refuse = true;
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
  });

  it('9: a file kind opened by a link cannot be opened here yet', async () => {
    const { token } = await createLinkedDoc('viewer');
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'POST' || !req.path.endsWith('/share-links/open')) return body;
      const opened = body as { asset: AssetResponse };
      return { ...opened, asset: { ...opened.asset, kind: 'file' } };
    };
    mountShareLink(JORDAN_ID, token, [], rewrite);
    const message = await screen.findByText('This type of file cannot be opened here yet.');
    expect(message.className).toContain('max-w-md');
    expect(screen.queryAllByText(NOT_AVAILABLE)).toHaveLength(0);
  });

  it('10: unstarring a link-only file removes the star at once, in the header', async () => {
    const { assetId, token } = await createLinkedDoc('viewer');
    const grantId = await grantJordan(assetId, 'viewer');
    await starAsJordan(assetId);
    await removeJordanGrant(assetId, grantId);
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await userEvent.click(await screen.findByRole('button', { name: 'Unstar file' }));
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Unstar file' })).toHaveLength(0));
    expect(screen.queryAllByRole('button', { name: 'Star file' })).toHaveLength(0);
    expect(
      recorded.filter((r) => r.method === 'DELETE' && r.path === `/v1/workspace/assets/${assetId}/star`)
    ).toHaveLength(1);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
  });

  it('10: a Base opened by a link shows, and unstarring it removes the star there too', async () => {
    const { assetId, token } = await createLinkedDoc('viewer', 'members', {
      kind: 'base',
      title: 'Shared link base',
    });
    const grantId = await grantJordan(assetId, 'viewer');
    await starAsJordan(assetId);
    await removeJordanGrant(assetId, grantId);
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded);
    await userEvent.click(await screen.findByRole('button', { name: 'Unstar Base' }));
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Unstar Base' })).toHaveLength(0));
    expect(screen.queryAllByRole('button', { name: 'Star Base' })).toHaveLength(0);
    expect(
      recorded.filter((r) => r.method === 'DELETE' && r.path === `/v1/workspace/assets/${assetId}/star`)
    ).toHaveLength(1);
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Shared link base' }).length).toBeGreaterThan(0);
  });

  it('11: on refusal the token leaves the mutation cache at once', async () => {
    const client = new QueryClient();
    mountShareLink(JORDAN_ID, 'no-such-link', [], undefined, { client });
    const message = await screen.findByText('Not found.');
    expect(message.className).toContain('max-w-md');
    await waitFor(() => expect(cacheText(client)).not.toContain('no-such-link'));
    expect(screen.getByRole('button', { name: 'Go to Workspace' })).toBeTruthy();
  });
});
