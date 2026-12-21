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
  MAYA_ID,
  resetDemo,
  type RecordedRequest,
} from './demoDriveHarness';
import { LINK_DOC, fakeWsTransport, findDocHeadings, mountShareLink } from './shareLinkOpenHarness';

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
    expect(screen.queryAllByRole('heading', { level: 1, name: LINK_DOC })).toHaveLength(0);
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
});
