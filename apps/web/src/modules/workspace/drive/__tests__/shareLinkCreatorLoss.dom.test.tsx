// An open share-link tab when its creator loses the right to share: the server's
// `permission.revoked` hint (asset id only) reaches the opener, the tab asks again by link
// id, and the answer decides — refused closes the file, answered keeps it open.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import { PERSISTENCE_STORAGE_KEY } from '../../../../data/persistence';
import { resetShareLinkSession } from '../../shareLinkOpened';
import {
  ALEX_ID,
  CHRIS_ID,
  ELENA_ID,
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

const pendingReleases: (() => void)[] = [];

function trackRelease(release: () => void): () => void {
  pendingReleases.push(release);
  return release;
}

afterEach(() => {
  while (pendingReleases.length > 0) {
    pendingReleases.pop()?.();
  }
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
    body: JSON.stringify({ kind: 'base', title: LINK_DOC, spaceId }),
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
    body: JSON.stringify({ kind: 'base', title: LINK_DOC, spaceId }),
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

/** Holds the first by-id ask for `linkId` until released; later asks pass through. */
function holdFirstAskFor(linkId: string) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    markSettled = resolve;
  });
  trackRelease(release);
  let held = false;
  const rewrite: DemoRewrite = async (req, body) => {
    const reqBody = req.body as { linkId?: string } | undefined;
    if (
      req.method === 'POST' &&
      req.path.endsWith('/share-links/open') &&
      reqBody?.linkId === linkId &&
      !held
    ) {
      held = true;
      try {
        await gate;
      } finally {
        markSettled();
      }
    }
    return body;
  };
  return { rewrite, release: () => release(), settled, wasHeld: () => held };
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
    trackRelease(releaseFirst);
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
    trackRelease(release);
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

  // In-session multi-link fallback: both opens happened via setOpenedShareLink in one
  // session (a full-page /share/ navigation starts with empty session memory, no fallback).
  it('falls back to an earlier link opened in this session for the same file, then closes when it is revoked too', async () => {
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

  it('a hint arriving while a fallback probe is in flight rechecks the promoted link', async () => {
    const { assetId, spaceId } = await spaceDocWithManagers([CHRIS_ID, JORDAN_ID]);
    const chrisLink = await createLinkAs(CHRIS_ID, assetId);
    const jordanLink = await createLinkAs(JORDAN_ID, assetId);
    mountShareLink(MAYA_ID, chrisLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();

    const hold = holdFirstAskFor(chrisLink.id);
    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, jordanLink.token, recorded, hold.rewrite, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // Jordan's link is refused; the probe of Chris's fallback link is held in flight.
    await removeSpaceMember(spaceId, JORDAN_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-jordan')));
    await waitFor(() => expect(hold.wasHeld()).toBe(true));
    // Chris loses the Space too, and a hint lands while the probe answer is held.
    await removeSpaceMember(spaceId, CHRIS_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-chris-during-probe')));
    hold.release();
    // The stale probe promotes Chris, then the counted hint rechecks and closes.
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
    expect(askedLinkIds(recorded)).toEqual([jordanLink.id, chrisLink.id, chrisLink.id]);
  });

  it('a share_link.revoked for the fallback arriving mid-probe prevents its promotion', async () => {
    const { assetId, spaceId } = await spaceDocWithManagers([CHRIS_ID, JORDAN_ID, ELENA_ID]);
    const elenaLink = await createLinkAs(ELENA_ID, assetId);
    const chrisLink = await createLinkAs(CHRIS_ID, assetId);
    const jordanLink = await createLinkAs(JORDAN_ID, assetId);
    mountShareLink(MAYA_ID, elenaLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();
    mountShareLink(MAYA_ID, chrisLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();

    const hold = holdFirstAskFor(chrisLink.id);
    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, jordanLink.token, recorded, hold.rewrite, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    await removeSpaceMember(spaceId, JORDAN_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-jordan')));
    await waitFor(() => expect(hold.wasHeld()).toBe(true));
    // Chris's link is revoked while its probe answer is held: it must not be promoted.
    act(() => {
      fake.emit({
        type: 'event',
        event: {
          id: 'e-revoke-chris',
          type: 'share_link.revoked',
          data: { shareLinkId: chrisLink.id, assetId, reason: 'revoked' },
        },
      });
    });
    hold.release();
    // The walk continues to Elena's link, which still admits.
    await waitFor(() =>
      expect(askedLinkIds(recorded)).toEqual([jordanLink.id, chrisLink.id, elenaLink.id])
    );
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);

    // The current link is Elena's now: losing her closes, though Chris's creator still could share.
    await removeSpaceMember(spaceId, ELENA_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-elena')));
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
  });

  it('reopening the same link while a recheck is in flight keeps the new open hint', async () => {
    const { assetId, spaceId, linkId, token } = await linkedByChris();
    const hold = holdFirstAskFor(linkId);
    const fake = fakeWsTransport();
    mountShareLink(MAYA_ID, token, [], hold.rewrite, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    act(() => fake.emit(revokedHint(assetId, 'e-first')));
    await waitFor(() => expect(hold.wasHeld()).toBe(true));

    // The same link opens again (a new open attempt) while the first ask is still held.
    cleanup();
    const fake2 = fakeWsTransport();
    mountShareLink(MAYA_ID, token, [], hold.rewrite, { ws: fake2.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    await removeChrisFromSpace(spaceId);
    act(() => fake2.emit(revokedHint(assetId, 'e-second')));
    // The new open's hint closes the file without waiting for the stale first ask.
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );
    hold.release();
    await act(async () => {
      await hold.settled;
      await Promise.resolve();
    });
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(1);
  });

  it('a transient error on the newest fallback continues to an older link and retains it', async () => {
    const { assetId, spaceId } = await spaceDocWithManagers([CHRIS_ID, JORDAN_ID, ELENA_ID]);
    const elenaLink = await createLinkAs(ELENA_ID, assetId);
    const chrisLink = await createLinkAs(CHRIS_ID, assetId);
    const jordanLink = await createLinkAs(JORDAN_ID, assetId);
    mountShareLink(MAYA_ID, elenaLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();
    mountShareLink(MAYA_ID, chrisLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();

    let failChrisOnce = true;
    const rewrite: DemoRewrite = (req, body) => {
      const reqBody = req.body as { linkId?: string } | undefined;
      if (
        failChrisOnce &&
        req.method === 'POST' &&
        req.path.endsWith('/share-links/open') &&
        reqBody?.linkId === chrisLink.id
      ) {
        failChrisOnce = false;
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Boom.' });
      }
      return body;
    };
    const fake = fakeWsTransport();
    const recorded: RecordedRequest[] = [];
    mountShareLink(MAYA_ID, jordanLink.token, recorded, rewrite, { ws: fake.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // Jordan refused, Chris's probe fails transiently: Elena's older link is promoted.
    await removeSpaceMember(spaceId, JORDAN_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-jordan')));
    await waitFor(() =>
      expect(askedLinkIds(recorded)).toEqual([jordanLink.id, chrisLink.id, elenaLink.id])
    );
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);

    // Chris was retained: when Elena's link is refused, Chris's link is probed again and stays.
    await removeSpaceMember(spaceId, ELENA_ID);
    act(() => fake.emit(revokedHint(assetId, 'e-elena')));
    await waitFor(() =>
      expect(askedLinkIds(recorded)).toEqual([
        jordanLink.id,
        chrisLink.id,
        elenaLink.id,
        elenaLink.id,
        chrisLink.id,
      ])
    );
    expect(screen.queryAllByText('This share link was revoked.')).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC }).length).toBeGreaterThan(0);
  });

  it('a fallback probe from an earlier open never suppresses revocation on a newer open', async () => {
    const { assetId, spaceId } = await spaceDocWithManagers([CHRIS_ID, JORDAN_ID, ELENA_ID]);
    const chrisLink = await createLinkAs(CHRIS_ID, assetId);
    const jordanLink = await createLinkAs(JORDAN_ID, assetId);
    const elenaLink = await createLinkAs(ELENA_ID, assetId);

    mountShareLink(MAYA_ID, chrisLink.token, []);
    expect((await findDocHeadings()).length).toBeGreaterThan(0);
    cleanup();

    const hold = holdFirstAskFor(chrisLink.id);
    const fake1 = fakeWsTransport();
    mountShareLink(MAYA_ID, jordanLink.token, [], hold.rewrite, { ws: fake1.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // Jordan's link is refused and starts probing Chris's link, which stays held in flight.
    await removeSpaceMember(spaceId, JORDAN_ID);
    act(() => fake1.emit(revokedHint(assetId, 'e-jordan-1')));
    await waitFor(() => expect(hold.wasHeld()).toBe(true));

    // While the earlier fallback probe is still held, Maya opens Elena's link (a newer open).
    cleanup();
    const fake2 = fakeWsTransport();
    mountShareLink(MAYA_ID, elenaLink.token, [], undefined, { ws: fake2.ws });
    expect((await findDocHeadings()).length).toBeGreaterThan(0);

    // Revoking Elena and Chris must recheck and close the newer open despite the old held probe.
    await removeSpaceMember(spaceId, CHRIS_ID);
    await removeSpaceMember(spaceId, ELENA_ID);
    act(() => fake2.emit(revokedHint(assetId, 'e-elena-new')));
    expect(await screen.findByText('This share link was revoked.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0)
    );

    hold.release();
    await act(async () => {
      await hold.settled;
      await Promise.resolve();
    });
  });
});
