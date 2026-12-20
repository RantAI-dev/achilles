// A revocation frame refreshes the Space list and the open Drive list, spread over time:
// the Space the person lost leaves the sidebar and its files leave the list, a Space they
// are viewing answers "not available" with no stale rows, and a burst of frames coalesces
// into one re-read round. The frame is only a hint; the re-reads decide what stays.
import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';

setDefaultTimeout(20_000);
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../../../api/errors';
import { useRuntimeActions } from '../../../../api/RuntimeProvider';
import type { Transport } from '../../../../api/http';
import { expectAbsent } from '../../../../test/expectAbsent';
import { workspaceKeys } from '../../../../api/queries/workspaceKeys';
import type { SpaceResponse } from '../../../../api/clients/workspace';
import {
  driveRuntime,
  mountDrive,
  resetDemo,
  ENGINEERING_SPACE_ID,
  JORDAN_ID,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import { fakeWsTransport } from './shareLinkOpenHarness';

afterEach(() => {
  cleanup();
  resetDemo();
});

function frame(type: string, data: Record<string, unknown>) {
  return {
    type: 'event',
    event: {
      id: `evt-${type}-${Math.random()}`,
      type,
      occurredAt: '2026-12-19T08:30:00.000Z',
      tenantId: 'org-1',
      data,
    },
  };
}

/** Runs `body` with `Math.random` pinned, so a spread delay lands where the test expects. */
async function withRandom(value: number, body: () => Promise<void>): Promise<void> {
  const real = Math.random;
  Math.random = () => value;
  try {
    await body();
  } finally {
    Math.random = real;
  }
}

let actAs: ((userId: string) => void) | null = null;

/** Captures the epoch-bumping persona switch the runtime offers. */
function EpochProbe() {
  actAs = useRuntimeActions().setActingUser;
  return null;
}

function mountLists(recorded: RecordedRequest[], rewrite?: DemoRewrite, client?: QueryClient) {
  const fake = fakeWsTransport();
  const runtime = driveRuntime(recorded, rewrite);
  runtime.ws = fake.ws;
  const view = mountDrive(runtime, { client, extra: <EpochProbe /> });
  return { fake, view };
}

/** The paged Space list read: its path carries `?limit=…`, unlike one Space's own read. */
const isSpacesListPath = (path: string) =>
  path === '/v1/workspace/spaces' || path.startsWith('/v1/workspace/spaces?');
const spacesReads = (recorded: RecordedRequest[]) =>
  recorded.filter((r) => r.method === 'GET' && isSpacesListPath(r.path)).length;
const assetListReads = (recorded: RecordedRequest[]) =>
  recorded.filter((r) => r.method === 'GET' && r.path.startsWith('/v1/workspace/assets?')).length;

/** Mounts with the first Space-list answer held after it was read, until `release` is called. */
function mountGatedSpaces(recorded: RecordedRequest[], rewrite?: DemoRewrite) {
  const fake = fakeWsTransport();
  const runtime = driveRuntime(recorded, rewrite);
  runtime.ws = fake.ws;
  const inner = runtime.router.forFeature('workspace');
  let openGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  let armed = true;
  let held = false;
  const transport: Transport = {
    async request<T>(req) {
      if (armed && req.method === 'GET' && isSpacesListPath(req.path)) {
        armed = false;
        const body = await inner.request<T>(req);
        held = true;
        await gate;
        return body;
      }
      return inner.request<T>(req);
    },
  };
  runtime.router.auth = transport;
  runtime.router.forFeature = () => transport;
  const view = mountDrive(runtime, { extra: <EpochProbe /> });
  return { fake, view, release: () => openGate(), firstHeld: () => held };
}

async function listRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('row').slice(1);
}

/** Lets the mount's own reads settle, so counts after this measure only the frame's re-read. */
async function settleLists(recorded: RecordedRequest[]) {
  await listRows();
  await new Promise((resolve) => setTimeout(resolve, 400));
  return { spaces: spacesReads(recorded), assets: assetListReads(recorded) };
}

describe('a revocation frame refreshes the Space and Drive lists', () => {
  it('a removed Space member: the viewed Space leaves the list and its files go with it', async () => {
    const recorded: RecordedRequest[] = [];
    let dropped = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (dropped && req.method === 'GET' && isSpacesListPath(req.path)) {
        const page = body as { data: SpaceResponse[]; nextCursor?: string | null };
        return { ...page, data: page.data.filter((s) => s.id !== ENGINEERING_SPACE_ID) };
      }
      return body;
    };
    const { fake } = mountLists(recorded, rewrite);
    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering' })).toBeTruthy();
    await waitFor(async () => expect((await listRows()).length).toBe(5));
    const before = await settleLists(recorded);

    dropped = true;
    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
      expect(await screen.findByText('This Space is not available')).toBeTruthy();
    });
    await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces));
    await waitFor(() => expect(assetListReads(recorded)).toBeGreaterThan(before.assets));
    // No stale Space in the sidebar, no stale files on screen.
    expectAbsent(screen.queryByRole('button', { name: 'Engineering' }));
    expectAbsent(screen.queryByRole('table'));
    // No header count for the unavailable Space: its five files are gone with it.
    const countBadge = () =>
      screen.getByRole('heading', { level: 1 }).parentElement?.querySelector('span.tabular-nums') ?? null;
    await waitFor(() => expectAbsent(countBadge()), { timeout: 4000 });
  });

  it('a bare hint (a removed team) refreshes both lists', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const before = await settleLists(recorded);

    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', {})));
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces));
      await waitFor(() => expect(assetListReads(recorded)).toBeGreaterThan(before.assets));
    });
  });

  it('a lowered single grant (an asset frame) refreshes both lists', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const before = await settleLists(recorded);

    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', { assetId: 'some-other-asset' })));
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces));
      await waitFor(() => expect(assetListReads(recorded)).toBeGreaterThan(before.assets));
    });
  });

  it('with a file open, the same frame also refreshes the lists behind it', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    // No list table sits behind the editor, so settle by time, not by rows.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const before = { spaces: spacesReads(recorded), assets: assetListReads(recorded) };

    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces));
    });
  });

  it('coalesces a burst of frames into one re-read round', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const start = await settleLists(recorded);

    act(() => fake.emit(frame('permission.revoked', {})));
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const singleRound = spacesReads(recorded) - start.spaces;
    expect(singleRound).toBeGreaterThanOrEqual(1);

    const beforeBurst = spacesReads(recorded);
    await withRandom(0.5, async () => {
      act(() => {
        fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID }));
        fake.emit(frame('permission.revoked', {}));
        fake.emit(frame('permission.revoked', { assetId: 'some-other-asset' }));
        fake.emit(frame('asset.trashed', { assetId: 'some-other-asset' }));
      });
      await new Promise((resolve) => setTimeout(resolve, 2500));
    });
    expect(spacesReads(recorded) - beforeBurst).toBe(singleRound);
  });

  it('spreads a broad frame over seconds, so a bulk removal does not stampede', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const before = await settleLists(recorded);

    await withRandom(0.99, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(spacesReads(recorded)).toBe(before.spaces);
      expect(assetListReads(recorded)).toBe(before.assets);
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces), {
        timeout: 4000,
      });
    });
  });

  it('refreshes promptly for a single-asset frame', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const before = await settleLists(recorded);

    await withRandom(0.99, async () => {
      act(() => fake.emit(frame('permission.revoked', { assetId: 'some-other-asset' })));
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces), {
        timeout: 1500,
      });
    });
  });

  it('leaves no pending refresh behind on unmount', async () => {
    const recorded: RecordedRequest[] = [];
    const client = new QueryClient();
    const { fake, view } = mountLists(recorded, undefined, client);
    await listRows();

    await withRandom(0.99, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
    });
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 2200));
    // A leaked timer would have invalidated the cached list; the cache says it never fired.
    expect(client.getQueryState(workspaceKeys.spaces(0))?.isInvalidated).toBe(false);
  });

  it('leaves no pending refresh behind on a session switch', async () => {
    const recorded: RecordedRequest[] = [];
    const client = new QueryClient();
    const { fake } = mountLists(recorded, undefined, client);
    await listRows();

    await withRandom(0.99, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
    });
    act(() => actAs!(JORDAN_ID));
    // The new session loads its own lists under the new epoch.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await new Promise((resolve) => setTimeout(resolve, 2200));
    // The waiting timer belonged to the old session: it must not fire into its cache either.
    expect(client.getQueryState(workspaceKeys.spaces(0))?.isInvalidated).toBe(false);
  });

  it('a revocation during the first Space read starts a fresh read instead of joining the stale one', async () => {
    const recorded: RecordedRequest[] = [];
    let dropped = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (dropped && req.method === 'GET' && isSpacesListPath(req.path)) {
        const page = body as { data: SpaceResponse[]; nextCursor?: string | null };
        return { ...page, data: page.data.filter((s) => s.id !== ENGINEERING_SPACE_ID) };
      }
      return body;
    };
    const { fake, release, firstHeld } = mountGatedSpaces(recorded, rewrite);
    // The first read has answered with the pre-revocation list and is still in flight.
    await waitFor(() => expect(firstHeld()).toBe(true));

    dropped = true;
    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
      // A second read starts after the frame, while the stale one is still pending.
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    });
    release();
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Engineering' })));
    await new Promise((resolve) => setTimeout(resolve, 400));
    // The stale pre-revocation answer never lands over the fresh one.
    expectAbsent(screen.queryByRole('button', { name: 'Engineering' }));
  });

  it('a single-asset frame after a Space frame does not pull the Space refresh into the narrow window', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const before = await settleLists(recorded);

    await withRandom(0.5, async () => {
      act(() => {
        fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID }));
        fake.emit(frame('permission.revoked', { assetId: 'some-other-asset' }));
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(spacesReads(recorded)).toBe(before.spaces);
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces), {
        timeout: 4000,
      });
    });
  });

  it('a Space frame after a single-asset frame still waits the broad window for the Space list', async () => {
    const recorded: RecordedRequest[] = [];
    const { fake } = mountLists(recorded);
    const before = await settleLists(recorded);

    await withRandom(0.5, async () => {
      act(() => {
        fake.emit(frame('permission.revoked', { assetId: 'some-other-asset' }));
        fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID }));
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(spacesReads(recorded)).toBe(before.spaces);
      await waitFor(() => expect(spacesReads(recorded)).toBeGreaterThan(before.spaces), {
        timeout: 4000,
      });
    });
  });

  it('an asset-list 404 on the viewed Space clears stale rows and count even while the Space list is still pending', async () => {
    const recorded: RecordedRequest[] = [];
    const fake = fakeWsTransport();
    const runtime = driveRuntime(recorded);
    runtime.ws = fake.ws;
    const inner = runtime.router.forFeature('workspace');
    let holdSpaces = false;
    let failAssets = false;
    let releaseSpaces: () => void = () => undefined;
    const heldSpaces = new Promise<void>((resolve) => {
      releaseSpaces = resolve;
    });
    const transport: Transport = {
      async request<T>(req) {
        if (holdSpaces && req.method === 'GET' && isSpacesListPath(req.path)) {
          await heldSpaces;
          return inner.request<T>(req);
        }
        if (
          failAssets &&
          req.method === 'GET' &&
          req.path.startsWith('/v1/workspace/assets?') &&
          req.path.includes(`spaceId=${ENGINEERING_SPACE_ID}`)
        ) {
          throw new ApiError({ status: 404, code: 'not_found', message: 'Not found' });
        }
        return inner.request<T>(req);
      },
    };
    runtime.router.auth = transport;
    runtime.router.forFeature = () => transport;
    mountDrive(runtime, { extra: <EpochProbe /> });

    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering' })).toBeTruthy();
    await waitFor(async () => expect((await listRows()).length).toBe(5));
    await settleLists(recorded);

    holdSpaces = true;
    failAssets = true;
    try {
      await withRandom(0, async () => {
        act(() => fake.emit(frame('permission.revoked', { spaceId: ENGINEERING_SPACE_ID })));
        expect(await screen.findByText('This Space is not available')).toBeTruthy();
      });
      expectAbsent(screen.queryByRole('table'));
      const countBadge = () =>
        screen.getByRole('heading', { level: 1 }).parentElement?.querySelector('span.tabular-nums') ?? null;
      await waitFor(() => expectAbsent(countBadge()), { timeout: 4000 });
    } finally {
      releaseSpaces();
    }
  });
});
