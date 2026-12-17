// Opening a share link (`/share/<token>`) on the demo door, one test per behaviour in the
// brief: sign-in return, once per visit, the opened file and address, session-only memory,
// the normal read winning, refusals and retry, revocation frames, and the actions a
// link-opened file does not offer.
import React from 'react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { demoRuntime } from '../../../../api/demoRuntime';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { WsTransport } from '../../../../api/ws';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { PERSISTENCE_STORAGE_KEY } from '../../../../data/persistence';
import type { WorkspaceDataSource } from '../../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { resetShareLinkSession } from '../../shareLinkOpened';
import { SessionGate } from '../../../../auth/SessionGate';
import { safeNextPath } from '../../../../auth/paths';
import { envelope, scriptedRuntime, tick } from '../../../../auth/__tests__/fakeServer';
import {
  ALEX_ID,
  JORDAN_ID,
  TAYLOR_ID,
  driveRuntime,
  resetDemo,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

const LINK_DOC = 'Shared link document';
/** The title as a level-1 heading; the header and the editor each render one. */
const findDocHeadings = () => screen.findAllByRole('heading', { level: 1, name: LINK_DOC });
const NOT_AVAILABLE = 'This file is not available. It may have been moved, or your access changed.';

afterEach(() => {
  cleanup();
  resetDemo();
  resetShareLinkSession();
  window.localStorage?.removeItem(PERSISTENCE_STORAGE_KEY);
});

/** A document Alex created and linked on the demo door itself, before mounting. */
async function createLinkedDoc(role = 'viewer', audience = 'members') {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const headers = { 'content-type': 'application/json' };
  const docRes = await demoRuntime!.fetch('/v1/workspace/assets', {
    method: 'POST', headers, body: JSON.stringify({ kind: 'doc', title: LINK_DOC }),
  });
  const doc = (await docRes.json()) as { id: string };
  const linkRes = await demoRuntime!.fetch(`/v1/workspace/assets/${doc.id}/share-links`, {
    method: 'POST', headers, body: JSON.stringify({ role, audience }),
  });
  const link = (await linkRes.json()) as { id: string; token: string };
  return { assetId: doc.id, linkId: link.id, token: link.token };
}

/** The demo snapshot opening as `userId`, so the opener's one open runs as that person. */
function personaDataSource(userId: string): WorkspaceDataSource {
  return {
    id: `seed-demo-${userId}`,
    mode: 'demo',
    loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: userId }),
  };
}

function mountShareLink(
  personaId: string,
  token: string,
  recorded: RecordedRequest[] = [],
  rewrite?: DemoRewrite,
  options: { ws?: WsTransport; client?: QueryClient; strict?: boolean } = {}
) {
  window.localStorage?.removeItem(PERSISTENCE_STORAGE_KEY);
  window.history.replaceState(null, '', `/share/${token}`);
  const runtime: RuntimeHandle = driveRuntime(recorded, rewrite);
  if (options.ws) runtime.ws = options.ws;
  const app = (
    <AchillesProvider dataSource={personaDataSource(personaId)}>
      <TooltipProvider>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  const placed = options.strict ? <React.StrictMode>{app}</React.StrictMode> : app;
  const routed = <RuntimeProvider runtime={runtime}>{placed}</RuntimeProvider>;
  return render(
    options.client ? <QueryClientProvider client={options.client}>{routed}</QueryClientProvider> : routed
  );
}

/** A socket stand-in the test drives by hand, delivered through the runtime handle. */
function fakeWsTransport() {
  const handlers = new Set<(frame: unknown) => void>();
  const ws: WsTransport = {
    connect() {},
    disconnect() {},
    send() {},
    state: () => 'open',
    onFrame(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    onResync: () => () => {},
  };
  return { ws, emit: (frame: unknown) => [...handlers].forEach((h) => h(frame)) };
}

/** Holds the open answer until `release`, so the loading state and address timing are visible. */
function gatedOpen() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rewrite: DemoRewrite = async (req, body) => {
    if (req.method === 'POST' && req.path.endsWith('/share-links/open')) await gate;
    return body;
  };
  return { rewrite, release: () => release() };
}

describe('opening a share link', () => {
  it('1: a signed-out visitor goes to sign-in and the saved next comes back to the link', async () => {
    const { runtime } = scriptedRuntime({ 'GET /v1/auth/me': () => envelope(401, 'unauthenticated') });
    const nav: string[] = [];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionGate
          runtime={runtime}
          navigate={(to: string) => nav.push(to)}
          location={{ pathname: '/share/AbC123', search: '' }}
        >
          <p>workspace</p>
        </SessionGate>
      </QueryClientProvider>
    );
    await tick(20);
    expect(nav).toEqual(['/login?next=%2Fshare%2FAbC123']);
    expect(screen.queryAllByText('workspace')).toHaveLength(0);
    expect(safeNextPath('?next=%2Fshare%2FAbC123')).toBe('/share/AbC123');
  });

  it('2: the link opens once per visit, also under a double mount, with loading shown', async () => {
    const { token } = await createLinkedDoc();
    const { rewrite, release } = gatedOpen();
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded, rewrite, { strict: true });
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(true)
    );
    release();
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    const opens = recorded.filter((r) => r.method === 'POST' && r.path.endsWith('/share-links/open'));
    expect(opens).toHaveLength(1);
    expect(opens[0].body).toEqual({ token });
  });

  it('3: an editor link shows the file editable and replaces the address with /workspace', async () => {
    const { token } = await createLinkedDoc('editor');
    const { rewrite, release } = gatedOpen();
    const history = window.history as unknown as {
      replaceState: (...args: unknown[]) => void;
      pushState: (...args: unknown[]) => void;
    };
    const origReplace = history.replaceState.bind(window.history);
    const origPush = history.pushState.bind(window.history);
    const replaces: string[] = [];
    const pushes: string[] = [];
    history.replaceState = (...args: unknown[]) => {
      replaces.push(String(args[2] ?? ''));
      origReplace(...args);
    };
    history.pushState = (...args: unknown[]) => {
      pushes.push(String(args[2] ?? ''));
      origPush(...args);
    };
    try {
      mountShareLink(JORDAN_ID, token, [], rewrite);
      await waitFor(() =>
        expect(
          screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
        ).toBe(true)
      );
      // Only what the open itself does to the address counts from here.
      replaces.length = 0;
      pushes.length = 0;
      release();
      expect((await findDocHeadings()).length).toBeGreaterThan(0);
      expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
      expect(screen.queryAllByText('Read-only', { exact: true })).toHaveLength(0);
      expect(window.location.pathname).toBe('/workspace');
      expect(replaces).toContain('/workspace');
      expect(pushes.filter((p) => p.includes(token))).toHaveLength(0);
      expect(window.location.href).not.toContain(token);
    } finally {
      history.replaceState = origReplace;
      history.pushState = origPush;
    }
  });

  it('4: the opened file lives in memory for this session only, nowhere else', async () => {
    const { token } = await createLinkedDoc('viewer');
    mountShareLink(JORDAN_ID, token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain(token);
    expect(window.localStorage.getItem(PERSISTENCE_STORAGE_KEY) ?? '').not.toContain(token);
    // A sign-out clears every store; the next session starts without the opened file.
    act(() => resetAllStores());
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
  });

  it('5: the normal read wins for everything except the link’s higher role', async () => {
    const { assetId, token } = await createLinkedDoc('editor');
    demoRuntime!.fetch.setActingUser(ALEX_ID);
    const grant = await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/grants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'jordan@rantai.test', role: 'viewer', notify: false }),
    });
    expect(grant.status).toBeLessThan(300);
    // The normal read answers as a viewer who may share, in a Space the link answer cannot name.
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${assetId}`) return body;
      const one = body as AssetResponse;
      return {
        ...one,
        space: { id: '00637132-63b1-519f-89a2-5521e22275b6', name: 'Normal space' },
        access: { ...one.access, role: 'viewer', canShare: true },
      };
    };
    mountShareLink(JORDAN_ID, token, [], rewrite);
    expect(await screen.findByText(/^Normal space · Updated/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Share' })).toBeTruthy();
    // The link's editor role still raises the viewer: editable, with no read-only badge.
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(screen.queryAllByText('Read-only', { exact: true })).toHaveLength(0);
  });

  it('6: a revoked link and an unknown link show the server message with Go to Workspace', async () => {
    const { assetId, linkId, token } = await createLinkedDoc();
    demoRuntime!.fetch.setActingUser(ALEX_ID);
    const revoked = await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/share-links/${linkId}`, {
      method: 'DELETE',
    });
    expect(revoked.status).toBeLessThan(300);
    mountShareLink(JORDAN_ID, token, []);
    expect(
      await screen.findByText('This share link was revoked. Ask the person who sent it for a new link.')
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Go to Workspace' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Recent' })).toBeTruthy();
    cleanup();

    mountShareLink(JORDAN_ID, 'no-such-link', []);
    expect(await screen.findByText('Not found.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go to Workspace' })).toBeTruthy();
  });

  it('6: expired and permission refusals show their message; another failure offers Try again', async () => {
    const { token } = await createLinkedDoc();
    const refusing = (code: string, message: string, status: number): DemoRewrite =>
      (req, body) => {
        if (req.method === 'POST' && req.path.endsWith('/share-links/open')) {
          throw new ApiError({ status, code, message });
        }
        return body;
      };
    mountShareLink(
      JORDAN_ID,
      token,
      [],
      refusing('share_link_expired', 'This share link has expired. Ask the person who sent it for a new link.', 404)
    );
    expect(
      await screen.findByText('This share link has expired. Ask the person who sent it for a new link.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go to Workspace' })).toBeTruthy();
    cleanup();

    mountShareLink(JORDAN_ID, token, [], refusing('permission_denied', 'You do not have permission to do this.', 403));
    expect(await screen.findByText('You do not have permission to do this.')).toBeTruthy();
    cleanup();

    let failing = true;
    const flaky: DemoRewrite = (req, body) => {
      if (failing && req.method === 'POST' && req.path.endsWith('/share-links/open')) {
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Boom.' });
      }
      return body;
    };
    mountShareLink(JORDAN_ID, token, [], flaky, {
      client: new QueryClient({ defaultOptions: { queries: { retryDelay: 10 } } }),
    });
    const retry = await screen.findByRole('button', { name: 'Try again' });
    failing = false;
    await userEvent.click(retry);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
  });

  it('6/8: a guest is refused a members link and opens a members-and-guests link read-only', async () => {
    const members = await createLinkedDoc('viewer', 'members');
    mountShareLink(TAYLOR_ID, members.token, []);
    expect(await screen.findByText('Not found.')).toBeTruthy();
    cleanup();

    const guests = await createLinkedDoc('viewer', 'members_and_guests');
    mountShareLink(TAYLOR_ID, guests.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(await screen.findByText('Read-only preview')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Share' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Star file' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Move to Space' })).toHaveLength(0);
  });

  it('7: a revocation frame for the open file’s link closes it and shows the link was revoked', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('viewer');
    const fake = fakeWsTransport();
    mountShareLink(JORDAN_ID, token, [], undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // A frame for another link leaves the open file alone.
    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-other', type: 'share_link.revoked', data: { shareLinkId: 'other-link', assetId, reason: 'revoked' } },
      });
    });
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);

    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-revoked', type: 'share_link.revoked', data: { shareLinkId: linkId, assetId, reason: 'revoked' } },
      });
    });
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Back to Drive' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Recent' })).toBeTruthy();
  });

  it('7: a link that now gives less ends too, also while another module is on screen', async () => {
    const { assetId, linkId, token } = await createLinkedDoc('editor');
    const fake = fakeWsTransport();
    mountShareLink(JORDAN_ID, token, [], undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    await waitFor(() => expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0));
    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-lowered', type: 'share_link.revoked', data: { shareLinkId: linkId, assetId, reason: 'role_lowered' } },
      });
    });
    await userEvent.click(screen.getAllByRole('button', { name: 'Workspace' })[0]!);
    expect(await screen.findByText('This share link was changed. Open it again to see the file.')).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
  });

  it('8: a link-opened file offers no Move, Share or star to a member without a grant', async () => {
    const { token } = await createLinkedDoc('editor');
    mountShareLink(JORDAN_ID, token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Move to Space' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Link to Project' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Share' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Star file' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Unstar file' })).toHaveLength(0);
  });
});
