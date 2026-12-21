// An open share-link tab when its creator loses the right to share: the server's
// `permission.revoked` hint (asset id only) reaches the opener, the tab asks again by link
// id, and the answer decides — refused closes the file, answered keeps it open.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { PERSISTENCE_STORAGE_KEY } from '../../../../data/persistence';
import { resetShareLinkSession } from '../../shareLinkOpened';
import {
  ALEX_ID,
  CHRIS_ID,
  JORDAN_ID,
  MAYA_ID,
  resetDemo,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import {
  LINK_DOC,
  fakeWsTransport,
  findDocHeadings,
  gatedOpen,
  mountShareLink,
} from './shareLinkOpenHarness';

afterEach(() => {
  cleanup();
  resetDemo();
  resetShareLinkSession();
  window.localStorage?.removeItem(PERSISTENCE_STORAGE_KEY);
});

/** Alex's document in a private Space Chris manages, and Chris's viewer link on it. */
async function linkedByChris() {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const spaceRes = await demoRuntime!.fetch('/v1/workspace/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Platform', visibility: 'private', managerIds: [CHRIS_ID] }),
  });
  expect(spaceRes.status).toBeLessThan(300);
  const { id: spaceId } = (await spaceRes.json()) as { id: string };
  const docRes = await demoRuntime!.fetch('/v1/workspace/assets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'doc', title: LINK_DOC, spaceId }),
  });
  expect(docRes.status).toBeLessThan(300);
  const { id: assetId } = (await docRes.json()) as { id: string };
  demoRuntime!.fetch.setActingUser(CHRIS_ID);
  const link = await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/share-links`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'viewer', audience: 'members' }),
  });
  expect(link.status).toBeLessThan(300);
  const created = (await link.json()) as { id: string; token: string };
  return { assetId, spaceId, linkId: created.id, token: created.token };
}

/** Alex removes Chris from the Space: Chris can no longer share the file. */
async function removeChrisFromSpace(spaceId: string): Promise<void> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const res = await demoRuntime!.fetch(`/v1/workspace/spaces/${spaceId}/members/${CHRIS_ID}`, {
    method: 'DELETE',
  });
  expect(res.status).toBeLessThan(300);
  // Direct calls act as Alex; hand the mounted persona back so transport calls act as Maya.
  demoRuntime!.fetch.setActingUser(MAYA_ID);
}

/** Alex's document in a private Space the given managers manage. */
async function spaceDocWithManagers(managerIds: string[]) {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const spaceRes = await demoRuntime!.fetch('/v1/workspace/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Platform', visibility: 'private', managerIds }),
  });
  expect(spaceRes.status).toBeLessThan(300);
  const { id: spaceId } = (await spaceRes.json()) as { id: string };
  const docRes = await demoRuntime!.fetch('/v1/workspace/assets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'doc', title: LINK_DOC, spaceId }),
  });
  expect(docRes.status).toBeLessThan(300);
  const { id: assetId } = (await docRes.json()) as { id: string };
  return { assetId, spaceId };
}

/** One viewer link on the asset, created by `actingId`. */
async function createLinkAs(actingId: string, assetId: string) {
  demoRuntime!.fetch.setActingUser(actingId);
  const link = await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/share-links`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'viewer', audience: 'members' }),
  });
  expect(link.status).toBeLessThan(300);
  return (await link.json()) as { id: string; token: string };
}

/** Alex removes `userId` from the Space. */
async function removeSpaceMember(spaceId: string, userId: string): Promise<void> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const res = await demoRuntime!.fetch(`/v1/workspace/spaces/${spaceId}/members/${userId}`, {
    method: 'DELETE',
  });
  expect(res.status).toBeLessThan(300);
  // Direct calls act as Alex; hand the mounted persona back so transport calls act as Maya.
  demoRuntime!.fetch.setActingUser(MAYA_ID);
}

/** A `permission.revoked` hint naming `assetId`, as the server frames an opener. */
function revokedHint(assetId: string, id: string) {
  return { type: 'event', event: { id, type: 'permission.revoked', data: { assetId } } };
}

/** The by-id re-ask ids among the recorded requests, in order. */
function askedLinkIds(recorded: RecordedRequest[]): string[] {
  return recorded
    .filter((r) => r.method === 'POST' && r.path.endsWith('/share-links/open'))
    .map((r) => (r.body as { linkId?: string } | undefined)?.linkId)
    .filter((id): id is string => typeof id === 'string');
}

describe('a share-link tab whose creator loses share rights', () => {
  it('closes at once when the hint arrives and the link no longer admits', async () => {
    const { assetId, spaceId, linkId, token } = await linkedByChris();
    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, token, recorded, undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // A hint naming another asset leaves the open file alone.
    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-other', type: 'permission.revoked', data: { assetId: 'another-asset' } },
      });
    });
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);

    await removeChrisFromSpace(spaceId);
    recorded.length = 0;
    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-creator', type: 'permission.revoked', data: { assetId } },
      });
    });
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
    // The tab asked again by link id; the refusal, not the hint, closed it.
    const asks = recorded.filter(
      (r) => r.method === 'POST' && r.path.endsWith('/share-links/open')
    );
    expect(asks).toHaveLength(1);
    expect(asks[0].body).toEqual({ linkId });
  });

  it('stays open when the hint arrives but the link still admits', async () => {
    const { assetId, token } = await linkedByChris();
    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, token, recorded, undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    recorded.length = 0;

    act(() => {
      fake.emit({
        type: 'event',
        event: { id: 'e-hint', type: 'permission.revoked', data: { assetId } },
      });
    });
    // The re-ask by link id answers, so the file stays: the hint alone never closes it.
    await waitFor(() =>
      expect(
        recorded.some((r) => r.method === 'POST' && r.path.endsWith('/share-links/open'))
      ).toBe(true)
    );
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
  });

  it('a hint arriving while a recheck is in flight runs one follow-up ask', async () => {
    const { assetId, spaceId, token } = await linkedByChris();
    const fake = fakeWsTransport();
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let held = false;
    const rewrite: DemoRewrite = async (req, body) => {
      const reqBody = req.body as { linkId?: string } | undefined;
      if (req.method === 'POST' && req.path.endsWith('/share-links/open') && reqBody?.linkId && !held) {
        held = true;
        await firstGate;
      }
      return body;
    };
    mountShareLink(MAYA_ID, token, [], rewrite, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // The first ask runs while the creator still qualifies; its answer is held back.
    act(() => fake.emit(revokedHint(assetId, 'e-first')));
    await waitFor(() => expect(held).toBe(true));
    // The creator loses the last share path and a second hint lands mid-flight.
    await removeChrisFromSpace(spaceId);
    act(() => fake.emit(revokedHint(assetId, 'e-second')));
    releaseFirst();
    // The stale first answer must not settle it: the follow-up ask refuses and closes.
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
  });

  it('a hint arriving while the first open is in flight rechecks once the open lands', async () => {
    const { assetId, spaceId, token } = await linkedByChris();
    const { rewrite, release } = gatedOpen();
    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, token, recorded, rewrite, { ws: fake.ws });
    await waitFor(() =>
      expect(
        screen.queryAllByRole('status').some((el) => el.textContent?.includes('Opening link'))
      ).toBe(true)
    );
    await removeChrisFromSpace(spaceId);
    act(() => fake.emit(revokedHint(assetId, 'e-mid-open')));
    release();
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
    expect(askedLinkIds(recorded)).toHaveLength(1);
  });

  it('falls back to an earlier opened link for the same file, then closes when it is revoked too', async () => {
    const { assetId, spaceId } = await spaceDocWithManagers([CHRIS_ID, JORDAN_ID]);
    const chrisLink = await createLinkAs(CHRIS_ID, assetId);
    const jordanLink = await createLinkAs(JORDAN_ID, assetId);
    mountShareLink(MAYA_ID, chrisLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();

    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, jordanLink.token, recorded, undefined, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // Jordan's link (the current one) loses its creator; Chris's earlier link still admits.
    await removeSpaceMember(spaceId, JORDAN_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-jordan')));
    await waitFor(() =>
      expect(askedLinkIds(recorded)).toEqual([jordanLink.id, chrisLink.id])
    );
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);

    // Chris's link is refused too: no fallback remains, so the file closes.
    await removeSpaceMember(spaceId, CHRIS_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-chris')));
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
  });
});
