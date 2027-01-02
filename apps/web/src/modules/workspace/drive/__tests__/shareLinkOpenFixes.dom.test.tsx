// The review fixes for opening a share link, one test per point: the link's own role, the
// trash, an open ending too late, one Try again request, never trapped, the link's end by
// time and by missed frames, a forgotten why, an unopenable kind, unstarring, and the token
// leaving the mutation cache on refusal.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { PERSISTENCE_STORAGE_KEY } from '../../../../data/persistence';
import { useConnectionRestored } from '../../connectionRestored';
import { resetAllStores } from '../../../../store/resetRegistry';
import {
  getOpenedShareLink,
  markOpenedShareLinkUnstarred,
  resetShareLinkSession,
  setOpenedShareLink,
  type OpenedShareLink,
} from '../../shareLinkOpened';
import { ALEX_ID, JORDAN_ID, navigateToEntity, switchToUser, resetDemo, type DemoRewrite, type RecordedRequest } from './demoDriveHarness';
import {
  LINK_DOC,
  NOT_AVAILABLE,
  UNKNOWN_LINK,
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

/** What the store holds for Jordan, whatever epoch the mounted session is at. */
function openedForJordan(): OpenedShareLink | null {
  for (let epoch = 0; epoch < 200; epoch += 1) {
    const opened = getOpenedShareLink(epoch, JORDAN_ID);
    if (opened) return opened;
  }
  return null;
}

/**
 * Jordan opens a starred file by a link that ends shortly; the question sent at that end is held
 * until `release`, then answered: `refused`, or still open with no end date.
 */
async function heldReAsk(answerAs: 'open' | 'refused') {
  const { assetId, token } = await createLinkedDoc('viewer', 'members', {});
  const grantId = await grantJordan(assetId, 'viewer');
  await starAsJordan(assetId);
  await removeJordanGrant(assetId, grantId);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const end = new Date(Date.now() + 1200).toISOString();
  const rewrite: DemoRewrite = async (req, body) => {
    if (!req.path.endsWith('/share-links/open')) return body;
    const answer = body as { link: object };
    if (!(req.body as { linkId?: string }).linkId) {
      return { ...answer, link: { ...answer.link, expiresAt: end } };
    }
    await gate;
    if (answerAs === 'refused') {
      throw new ApiError({ status: 410, code: 'share_link_expired', message: 'Expired.' });
    }
    return { ...answer, link: { ...answer.link, expiresAt: null } };
  };
  const recorded: RecordedRequest[] = [];
  mountShareLink(JORDAN_ID, token, recorded, rewrite);
  expect((await findDocHeadings()).length).toBeGreaterThan(0);
  const opened = openedForJordan();
  if (!opened) throw new Error('the link did not open');
  await waitFor(() => expect(opensOf(recorded)).toHaveLength(2), { timeout: 3000 });
  const settle = () =>
    act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
  return { assetId, opened, settle };
}

/** A mounted `useConnectionRestored` subscriber counting reconnects, on a hand-driven socket. */
function RestoredProbe({ onRestored }: { onRestored: () => void }) {
  useConnectionRestored(onRestored);
  return null;
}

function probeRuntime(ws: RuntimeHandle['ws']): RuntimeHandle {
  const unused: Transport = { request: () => Promise.reject(new Error('unused')) };
  const noFetch: FetchLike = () => Promise.reject(new Error('unused'));
  return {
    router: { auth: unused, forFeature: () => unused, external: () => noFetch },
    setActingUser: () => {},
    resetDemo: () => {},
    ws,
  };
}

const readyFrame = () => ({ type: 'ready', userId: JORDAN_ID, orgId: 'org-1' });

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

  it('2: a trashed file opened through a link shows its trashed state, taking nothing from the link', async () => {
    const { assetId, token } = await createLinkedDoc('editor', 'members', { kind: 'base' });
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
    // A trashed file never opens its editor; the rights rule itself is pinned in editorAsset.test.ts.
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.getByText('Only the owner or a Space manager can restore this file.')).toBeTruthy();
    expect(document.querySelectorAll('textarea')).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Share' })).toHaveLength(0);
  });

  it('3: an open answering after a persona switch does nothing for the next person', async () => {
    const { token } = await createLinkedDoc('editor');
    const { rewrite, settle } = gatedOpen();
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
    await settle();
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
    const { rewrite, settle } = gatedOpen();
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
    await settle();
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Recent' }).length).toBeGreaterThan(0);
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
    await second.settle();
    expect(screen.queryAllByRole('heading', { level: 1, name: 'My Drive' }).length).toBeGreaterThan(0);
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

  it('6: a link whose end date was taken off stays open when the old end arrives', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('viewer', 'members', {
      expiresAt: new Date(Date.now() + 1500).toISOString(),
    });
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // The owner takes the end date off while Jordan's tab is open.
    demoRuntime!.fetch.setActingUser(ALEX_ID);
    const patched = await demoRuntime!.fetch(
      `/v1/workspace/assets/${assetId}/share-links/${linkId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expiresAt: null }),
      }
    );
    expect(patched.status).toBe(200);
    // The shared demo fetch acts as Alex now; Jordan's tab keeps acting as Jordan.
    demoRuntime!.fetch.setActingUser(JORDAN_ID);

    // Past the old end: the tab asked again by link id, heard the link lives, and stayed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
    });
    expect(screen.queryAllByText('This share link has expired.')).toHaveLength(0);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(
      recorded.some(
        (r) =>
          r.method === 'POST' &&
          r.path.endsWith('/share-links/open') &&
          (r.body as { linkId?: string })?.linkId === linkId
      )
    ).toBe(true);
    expect(
      recorded.filter(
        (r) =>
          r.method === 'POST' &&
          r.path.endsWith('/share-links/open') &&
          (r.body as { linkId?: string })?.linkId === linkId
      )
    ).toHaveLength(1);
  });

  it('6: a slow re-ask answer sends one request and arms no tight-loop timers', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('viewer', 'members', {});
    const grantId = await grantJordan(assetId, 'viewer');
    await starAsJordan(assetId);
    await removeJordanGrant(assetId, grantId);
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    // The stored link never ends, so the re-ask is not refused at once: the first open by token
    // names a near end, and only the re-ask by link id is held.
    const end = new Date(Date.now() + 1200).toISOString();
    const rewrite: DemoRewrite = async (req, body) => {
      if (!req.path.endsWith('/share-links/open')) return body;
      if ((req.body as { linkId?: string }).linkId) await gate;
      const answer = body as { link: object };
      return { ...answer, link: { ...answer.link, expiresAt: end } };
    };
    const recorded: RecordedRequest[] = [];
    const realSetTimeout = globalThis.setTimeout;
    let nearZeroTimers = 0;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if ((ms ?? 0) <= 1) nearZeroTimers += 1;
      return realSetTimeout(fn, ms, ...(rest as []));
    }) as typeof setTimeout;
    try {
      mountShareLink(JORDAN_ID, token, recorded, rewrite);
      expect((await findDocHeadings()).length).toBeGreaterThan(0);
      nearZeroTimers = 0;
      // Past the end date, with the answer still on its way: one ask goes out, and behind it
      // no zero-delay timer is armed while the answer is outstanding.
      await act(async () => {
        await new Promise((resolve) => realSetTimeout(resolve, 1800));
      });
      expect(nearZeroTimers).toBe(0);
      // Something else changes the opened file meanwhile, so the effect runs again: still no loop.
      await act(async () => {
        markOpenedShareLinkUnstarred(assetId);
        await new Promise((resolve) => realSetTimeout(resolve, 200));
      });
      expect(nearZeroTimers).toBeLessThan(5);
      expect(
        recorded.filter(
          (r) =>
            r.method === 'POST' &&
            r.path.endsWith('/share-links/open') &&
            (r.body as { linkId?: string })?.linkId === linkId
        )
      ).toHaveLength(1);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    // The answer lands with an end that has passed: the view ends.
    await act(async () => {
      releaseGate();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await screen.findByText('This share link has expired.')).toBeTruthy();
  });

  it('6: a star taken off while the end date is asked about stays off', async () => {
    const { assetId, settle } = await heldReAsk('open');
    act(() => markOpenedShareLinkUnstarred(assetId));
    await settle();
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(openedForJordan()?.asset.isStarred).toBe(false);
    expect(screen.queryAllByRole('button', { name: 'Unstar file' })).toHaveLength(0);
  });

  it('6: a refusal asked for by an earlier open does not end the link opened again since', async () => {
    const { opened, settle } = await heldReAsk('refused');
    act(() => setOpenedShareLink({ ...opened, expiresAt: null }));
    await settle();
    expect(openedForJordan()?.linkId).toBe(opened.linkId);
    expect(screen.queryAllByText('This share link has expired.')).toHaveLength(0);
  });

  it('6: an answer whose end this browser already counts as past ends the view, asking once', async () => {
    // The stored link never ends; the answers carry the dates. The first open says the end is
    // near, the re-ask says an end this browser's clock already counts as past (its clock runs
    // ahead of the server's): the view ends as expired, and no second ask follows.
    const { token } = await createLinkedDoc('viewer', 'members', {});
    const rewrite: DemoRewrite = (req, body) => {
      const answer = body as { link: { linkId: string; expiresAt: string | null } };
      const askedById = (req.body as { linkId?: string } | undefined)?.linkId;
      const expiresAt = askedById
        ? new Date(Date.now() - 1000).toISOString()
        : new Date(Date.now() + 1200).toISOString();
      return { ...answer, link: { ...answer.link, expiresAt } };
    };
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded, rewrite);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
    });
    expect(await screen.findByText('This share link has expired.')).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    const asks = recorded.filter(
      (r) =>
        r.method === 'POST' &&
        r.path.endsWith('/share-links/open') &&
        (r.body as { linkId?: string })?.linkId !== undefined
    );
    expect(asks).toHaveLength(1);
  });

  it('6: a link whose end date moved later stays open at the old end, asking once', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('viewer', 'members', {
      expiresAt: new Date(Date.now() + 1200).toISOString(),
    });
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    demoRuntime!.fetch.setActingUser(ALEX_ID);
    const patched = await demoRuntime!.fetch(
      `/v1/workspace/assets/${assetId}/share-links/${linkId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      }
    );
    expect(patched.status).toBe(200);
    demoRuntime!.fetch.setActingUser(JORDAN_ID);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
    });
    expect(screen.queryAllByText('This share link has expired.')).toHaveLength(0);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(
      recorded.filter(
        (r) =>
          r.method === 'POST' &&
          r.path.endsWith('/share-links/open') &&
          (r.body as { linkId?: string })?.linkId === linkId
      )
    ).toHaveLength(1);
  });

  it('6: the end is measured again after the computer slept, and a far end is waited out in steps', async () => {
    const HOUR = 3_600_000;
    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    let delays: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, ms, ...(rest as []));
    }) as typeof setTimeout;
    try {
      const soon = await createLinkedDoc('viewer', 'members', { expiresAt: new Date(realNow() + 4 * HOUR).toISOString() });
      mountShareLink(JORDAN_ID, soon.token, []);
      expect((await findDocHeadings()).length).toBeGreaterThan(0);
      // Three hours pass, in which no timer ran.
      Date.now = () => realNow() + 3 * HOUR;
      delays = [];
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      expect(delays.some((ms) => ms > 0.9 * HOUR && ms <= HOUR)).toBe(true);
      Date.now = () => realNow() + 4 * HOUR + 1000;
      act(() => void window.dispatchEvent(new Event('focus')));
      expect(await screen.findByText('This share link has expired.')).toBeTruthy();
      Date.now = realNow;
      cleanup();

      delays = [];
      const far = await createLinkedDoc('viewer', 'members', { expiresAt: new Date(realNow() + 40 * 24 * HOUR).toISOString() });
      mountShareLink(JORDAN_ID, far.token, []);
      expect((await findDocHeadings()).length).toBeGreaterThan(0);
      expect(Math.max(...delays)).toBe(2_147_483_647);
    } finally {
      Date.now = realNow;
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('after a store reset the first ready is the first again, for every mounted subscriber', () => {
    const fake = fakeWsTransport();
    let first = 0;
    let second = 0;
    const unused: Transport = { request: () => Promise.reject(new Error('unused')) };
    const noFetch: FetchLike = () => Promise.reject(new Error('unused'));
    const runtime: RuntimeHandle = {
      router: { auth: unused, forFeature: () => unused, external: () => noFetch },
      setActingUser: () => {},
      resetDemo: () => {},
      ws: fake.ws,
    };
    const Probe = ({ onRestored }: { onRestored: () => void }) => {
      useConnectionRestored(onRestored);
      return null;
    };
    render(
      <RuntimeProvider runtime={runtime}>
        <Probe
          onRestored={() => {
            first += 1;
          }}
        />
        <Probe
          onRestored={() => {
            second += 1;
          }}
        />
      </RuntimeProvider>
    );
    const ready = () =>
      act(() => {
        fake.emit({ type: 'ready', userId: JORDAN_ID, orgId: 'org-1' });
      });
    ready();
    expect(first).toBe(0);
    expect(second).toBe(0);
    ready();
    expect(first).toBe(1);
    expect(second).toBe(1);

    // Persona switch / sign-out reset: the next ready is the new session's first, so a link
    // opened after it stays open; only the ready after that counts as a reconnect.
    resetAllStores();
    ready();
    expect(first).toBe(1);
    expect(second).toBe(1);
    ready();
    expect(first).toBe(2);
    expect(second).toBe(2);
  });

  it('a subscriber mounting after the first ready counts the next ready as a reconnect', () => {
    resetAllStores();
    const fake = fakeWsTransport();
    let first = 0;
    let second = 0;
    const runtime = probeRuntime(fake.ws);
    const view = render(
      <RuntimeProvider runtime={runtime}>
        <RestoredProbe
          onRestored={() => {
            first += 1;
          }}
        />
      </RuntimeProvider>
    );
    const ready = () =>
      act(() => {
        fake.emit(readyFrame());
      });
    ready();
    expect(first).toBe(0);

    view.rerender(
      <RuntimeProvider runtime={runtime}>
        <RestoredProbe
          onRestored={() => {
            first += 1;
          }}
        />
        <RestoredProbe
          onRestored={() => {
            second += 1;
          }}
        />
      </RuntimeProvider>
    );
    ready();
    expect(first).toBe(1);
    expect(second).toBe(1);
  });

  it('a new socket starts ready counting over: its first ready is not a reconnect', () => {
    resetAllStores();
    const fake1 = fakeWsTransport();
    const fake2 = fakeWsTransport();
    let restored = 0;
    const onRestored = () => {
      restored += 1;
    };
    const firstMount = render(
      <RuntimeProvider runtime={probeRuntime(fake1.ws)}>
        <RestoredProbe onRestored={onRestored} />
      </RuntimeProvider>
    );
    act(() => {
      fake1.emit(readyFrame());
    });
    expect(restored).toBe(0);

    firstMount.unmount();
    render(
      <RuntimeProvider runtime={probeRuntime(fake2.ws)}>
        <RestoredProbe onRestored={onRestored} />
      </RuntimeProvider>
    );
    act(() => {
      fake2.emit(readyFrame());
    });
    expect(restored).toBe(0);
    act(() => {
      fake2.emit(readyFrame());
    });
    expect(restored).toBe(1);
  });

  it('7: normal access keeps the file after missed frames', async () => {
    const { assetId, token } = await createLinkedDoc('editor');
    await grantJordan(assetId, 'viewer');
    const fake = fakeWsTransport();
    mountShareLink(JORDAN_ID, token, [], undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await findEnabledEditor();
    act(() => fake.emitResync());
    await findDisabledEditor();
    expect(screen.queryAllByText(CONNECTION_LOST)).toHaveLength(0);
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
    const { assetId, linkId, token } = await createLinkedDoc('editor');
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
    await findEnabledEditor();
    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-revoked', type: 'share_link.revoked', data: { shareLinkId: linkId, assetId, reason: 'revoked' } },
      });
    });
    // Normal access keeps the file open past the link's end, with the role it gives.
    await findDisabledEditor();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
    refuse = true;
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
  });

  it('8: a trashed file ends the link view with the trash message', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('viewer');
    const fake = fakeWsTransport();
    mountShareLink(JORDAN_ID, token, [], undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    act(() => {
      fake.emit({
        type: 'event',
        event: {
          id: 'e-trashed',
          type: 'share_link.revoked',
          data: { shareLinkId: linkId, assetId, reason: 'asset_trashed' },
        },
      });
    });
    expect(
      await screen.findByText('This file is in Trash. Open the link again after it is restored.')
    ).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
  });

  it('8: leaving the file forgets why its link ended', async () => {
    const { assetId, token } = await createLinkedDoc('viewer');
    const fake = fakeWsTransport();
    mountShareLink(JORDAN_ID, token, [], undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    act(() => fake.emitResync());
    expect(await screen.findByText(CONNECTION_LOST)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'My Drive' })).toBeTruthy();
    act(() => navigateToEntity!('workspace', assetId));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByText(CONNECTION_LOST)).toHaveLength(0);
  });

  it('5: Recent leaves the link, while it opens and after a refusal', async () => {
    const { token } = await createLinkedDoc('viewer');
    const { rewrite, settle } = gatedOpen();
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded, rewrite);
    await waitFor(() => expect(screen.queryAllByText(/Opening link/).length).toBeGreaterThan(0));
    await userEvent.click(screen.getByRole('button', { name: 'Recent' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Recent' })).toBeTruthy();
    expect(window.location.pathname).toBe('/workspace');
    await settle();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    expect(opensOf(recorded)).toHaveLength(1);
    cleanup();

    mountShareLink(JORDAN_ID, 'no-such-link');
    await screen.findByText(UNKNOWN_LINK);
    await userEvent.click(screen.getByRole('button', { name: 'Recent' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Recent' })).toBeTruthy();
    expect(screen.queryAllByText(UNKNOWN_LINK)).toHaveLength(0);
  });

  it('a file asked for by a notification takes the place of the opener; refused later, it says so', async () => {
    const { assetId } = await createLinkedDoc('viewer');
    await grantJordan(assetId, 'viewer');
    let refuse = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${assetId}`) return body;
      if (refuse) throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      return { ...(body as AssetResponse), kind: 'file' };
    };
    const client = new QueryClient();
    mountShareLink(JORDAN_ID, 'no-such-link', [], rewrite, { client });
    await screen.findByText(UNKNOWN_LINK);
    act(() => navigateToEntity!('workspace', assetId));
    expect(await screen.findByRole('heading', { level: 1, name: LINK_DOC })).toBeTruthy();
    refuse = true;
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
  });

  it('an answer that comes after the stores were reset, as on a sign-out, opens nothing', async () => {
    const { token } = await createLinkedDoc('viewer');
    const { rewrite, settle } = gatedOpen();
    mountShareLink(JORDAN_ID, token, [], rewrite);
    await waitFor(() => expect(screen.queryAllByText(/Opening link/).length).toBeGreaterThan(0));
    act(() => resetShareLinkSession());
    await settle();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
  });

  it('9: a file kind opened by a link shows the file view with its name', async () => {
    const { token } = await createLinkedDoc('viewer');
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'POST' || !req.path.endsWith('/share-links/open')) return body;
      const opened = body as { asset: AssetResponse };
      return { ...opened, asset: { ...opened.asset, kind: 'file' } };
    };
    mountShareLink(JORDAN_ID, token, [], rewrite);
    expect(await screen.findByRole('heading', { level: 1, name: LINK_DOC })).toBeTruthy();
    expect(screen.queryAllByText(NOT_AVAILABLE)).toHaveLength(0);
    expect(screen.queryAllByText('This type of file cannot be opened here yet.')).toHaveLength(0);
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
    const message = await screen.findByText(UNKNOWN_LINK);
    expect(message.className).toContain('max-w-md');
    await waitFor(() => expect(cacheText(client)).not.toContain('no-such-link'));
    expect(screen.getByRole('button', { name: 'Go to Workspace' })).toBeTruthy();
  });
});
