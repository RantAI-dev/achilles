// A revocation frame re-reads the open file at once: the frame is only a hint, so a refused
// re-read closes the view and an answered one leaves the file (and its place) untouched. A burst
// of frames coalesces into one re-read, and a frame naming another file does nothing.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { accessFrameDelayMs, BROAD_FRAME_MAX_DELAY_MS } from '../useAssetRecheck';
import { fakeWsTransport } from './shareLinkOpenHarness';

const PRODUCT_LAUNCH_PLAN = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const NOT_AVAILABLE = 'This file is not available. It may have been moved, or your access changed.';

afterEach(() => {
  demoRuntime!.fetch.reset();
});

const refused404 = () => new ApiError({ status: 404, code: 'not_found', message: 'Not found' });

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

/** The demo door, except that the named asset's record is answered as `rewrite` says. */
function servedWith(
  assetId: string,
  rewrite: (record: AssetResponse) => AssetResponse,
  onRequest?: (path: string) => void
): RuntimeHandle {
  const demo = demoRuntime!;
  const demoTransport = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      onRequest?.(req.path);
      const body = await demoTransport.request<T>(req);
      if (req.method === 'GET' && req.path === `/v1/workspace/assets/${assetId}`) {
        return rewrite(body as unknown as AssetResponse) as unknown as T;
      }
      return body;
    },
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

function mountDrive(runtime: RuntimeHandle) {
  window.history.replaceState(null, '', '/workspace');
  const shell = (
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RuntimeProvider runtime={runtime}>{shell}</RuntimeProvider>
    </QueryClientProvider>
  );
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

/** The demo door, except the second read of the asset hangs until `release`, and later
 *  reads are refused. The first read answers normally, so the file opens. */
function heldSecondRead() {
  const demo = demoRuntime!;
  const demoTransport = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  let started = 0;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const body = await demoTransport.request<T>(req);
      if (req.method === 'GET' && req.path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) {
        started += 1;
        if (started === 2) await gate;
        if (started >= 3) throw refused404();
        return body;
      }
      return body;
    },
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
  return {
    runtime,
    started: () => started,
    release: () => releaseGate(),
    untilStarted: async (n: number) => {
      for (let i = 0; i < 100 && started < n; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(started).toBeGreaterThanOrEqual(n);
    },
  };
}

/** The demo door, except the FIRST read of the asset hangs until `release` answers it stale,
 *  and every later read is refused. While the first read is pending the open file's Space is
 *  still unknown, so a Space frame cannot be checked against it yet. */
function heldFirstRead() {
  const demo = demoRuntime!;
  const demoTransport = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  let started = 0;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const body = await demoTransport.request<T>(req);
      if (req.method === 'GET' && req.path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) {
        started += 1;
        if (started === 1) await gate;
        if (started >= 2) throw refused404();
        return body;
      }
      return body;
    },
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
  return {
    runtime,
    started: () => started,
    release: () => releaseGate(),
    untilStarted: async (n: number) => {
      for (let i = 0; i < 100 && started < n; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(started).toBeGreaterThanOrEqual(n);
    },
  };
}

async function openPlan(runtime: RuntimeHandle) {
  const fake = fakeWsTransport();
  runtime.ws = fake.ws;
  mountDrive(runtime);
  await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
  expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
  return fake;
}

describe('a revocation frame for the open file', () => {
  it('closes the file at once when the re-read is refused', async () => {
    let refuse = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw refused404();
      return record;
    });
    const fake = await openPlan(runtime);

    refuse = true;
    act(() => fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN })));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
  });

  it('shows the trashed view, focused, when the re-read answers trashed', async () => {
    let trashed = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) =>
      trashed
        ? { ...record, trashedAt: '2026-12-19T08:30:00.000Z', purgeAt: '2027-01-18T08:30:00.000Z' }
        : record
    );
    const fake = await openPlan(runtime);

    trashed = true;
    // A trash frame is broad and spreads over 0–2 s; pin the draw so the switch lands fast.
    await withRandom(0.1, async () => {
      act(() => fake.emit(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN })));
      expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
      const back = await screen.findByRole('button', { name: /Back/ });
      expect(document.activeElement).toBe(back);
    });
  });

  it('a frame cancels a read started before it and reads again', async () => {
    const held = heldSecondRead();
    const fake = await openPlan(held.runtime);
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();

    // A resync re-read starts and hangs; the editor keeps showing the old data meanwhile.
    act(() => fake.emitResync());
    await held.untilStarted(2);
    expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();

    // The frame must not accept that hung read as its answer when it finally returns 200:
    // it cancels it and starts a fresh read, which is refused.
    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN })));
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(held.started()).toBeGreaterThanOrEqual(3);
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();

    held.release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
    expect(screen.getByText(NOT_AVAILABLE)).toBeTruthy();
  });

  it('a frame during the first read still re-reads after the stale answer lands (draw 0.85)', async () => {
    const held = heldFirstRead();
    const fake = fakeWsTransport();
    held.runtime.ws = fake.ws;
    mountDrive(held.runtime);
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    await held.untilStarted(1);

    // The first read is still pending, so the file's Space is unknown: the Space frame asks
    // for a re-read after the long window's draw (0.85 * 2 s). The waiting timer must survive
    // the Space becoming known when the stale 200 lands 100 ms later.
    await withRandom(0.85, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: 'space-1' })));
      await new Promise((resolve) => setTimeout(resolve, 100));
      held.release();
      expect(
        await screen.findByText(NOT_AVAILABLE, undefined, { timeout: 4000 })
      ).toBeTruthy();
    });
    expect(held.started()).toBeGreaterThanOrEqual(2);
  });

  it('a frame during the first read replaces the pending read (draw 0)', async () => {
    const held = heldFirstRead();
    const fake = fakeWsTransport();
    held.runtime.ws = fake.ws;
    mountDrive(held.runtime);
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    await held.untilStarted(1);

    // Draw 0 fires the re-read at once, while the first read is still pending: it must cancel
    // and replace that read, so the stale 200 released afterwards never opens the file.
    await withRandom(0, async () => {
      act(() => fake.emit(frame('permission.revoked', { spaceId: 'space-1' })));
      await new Promise((resolve) => setTimeout(resolve, 100));
      held.release();
      expect(
        await screen.findByText(NOT_AVAILABLE, undefined, { timeout: 4000 })
      ).toBeTruthy();
    });
    expect(held.started()).toBeGreaterThanOrEqual(2);
  });

  it('a broad-flagged asset frame waits out the long window', async () => {
    let refuse = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw refused404();
      return record;
    });
    const fake = await openPlan(runtime);

    refuse = true;
    // Draw near the top: a broad frame fires its re-read after ~1980 ms, an asset frame
    // after ~247 ms. Inside 600 ms the file must still be open.
    await withRandom(0.99, async () => {
      act(() =>
        fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN, broad: true }))
      );
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    });
  });

  it('keeps the file open, with one re-read, when access remains another way', async () => {
    let assetReads = 0;
    const runtime = servedWith(
      PRODUCT_LAUNCH_PLAN,
      (record) => record,
      (path) => {
        if (path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) assetReads += 1;
      }
    );
    const fake = await openPlan(runtime);
    // Let the open's own reads settle, so the count below measures only the frame's re-read.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const readsAfterOpen = assetReads;

    act(() => fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN })));
    // The re-read lands within the coalescing delay; wait until it has.
    await screen.findByRole('button', { name: 'AI Writing Assist' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    // One re-read round for the frame (the harness's second observer may read once more).
    expect(assetReads - readsAfterOpen).toBeGreaterThanOrEqual(1);
    expect(assetReads - readsAfterOpen).toBeLessThanOrEqual(2);
    expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(screen.queryAllByText(NOT_AVAILABLE)).toHaveLength(0);
  });

  it('coalesces a burst of frames into one re-read', async () => {
    let assetReads = 0;
    const runtime = servedWith(
      PRODUCT_LAUNCH_PLAN,
      (record) => record,
      (path) => {
        if (path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) assetReads += 1;
      }
    );
    const fake = await openPlan(runtime);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const readsAfterOpen = assetReads;

    // One frame first, to learn what a single re-read round costs in this harness.
    act(() => fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN })));
    await new Promise((resolve) => setTimeout(resolve, 600));
    const singleRound = assetReads - readsAfterOpen;
    expect(singleRound).toBeGreaterThanOrEqual(1);

    const readsBeforeBurst = assetReads;
    act(() => {
      fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN }));
      fake.emit(frame('permission.revoked', { spaceId: 'space-1' }));
      fake.emit(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN }));
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    // The burst coalesces into the same single round, not one read per frame.
    expect(assetReads - readsBeforeBurst).toBe(singleRound);
    expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
  });

  it('ignores a frame that names another file', async () => {
    let assetReads = 0;
    const runtime = servedWith(
      PRODUCT_LAUNCH_PLAN,
      (record) => record,
      (path) => {
        if (path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) assetReads += 1;
      }
    );
    const fake = await openPlan(runtime);
    const readsAfterOpen = assetReads;

    act(() => fake.emit(frame('permission.revoked', { assetId: 'some-other-asset' })));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(assetReads).toBe(readsAfterOpen);
    expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
  });

  it('a broad frame behind a waiting asset frame does not push the read later', async () => {
    let refuse = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw refused404();
      return record;
    });
    const fake = await openPlan(runtime);

    refuse = true;
    // Both draws near the top of their windows: the asset frame fires in ~247 ms, the broad
    // one would in ~1980 ms. The close must land on the earlier time, well inside 1500 ms.
    await withRandom(0.99, async () => {
      act(() => {
        fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN }));
        fake.emit(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN }));
      });
      expect(
        await screen.findByText(NOT_AVAILABLE, undefined, { timeout: 1500 })
      ).toBeTruthy();
    });
  });

  it('an asset frame overtakes a broad frame that is already waiting', async () => {
    let refuse = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw refused404();
      return record;
    });
    const fake = await openPlan(runtime);

    refuse = true;
    await withRandom(0.99, async () => {
      act(() => {
        fake.emit(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN }));
        fake.emit(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN }));
      });
      expect(
        await screen.findByText(NOT_AVAILABLE, undefined, { timeout: 1500 })
      ).toBeTruthy();
    });
  });
});

describe('accessFrameDelayMs', () => {
  const half = () => 0.5;

  it('spreads an asset frame over 0–250 ms and every broad frame over 0–2 s', () => {
    expect(
      accessFrameDelayMs(frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN }), PRODUCT_LAUNCH_PLAN, half)
    ).toBe(125);
    expect(
      accessFrameDelayMs(frame('permission.revoked', { spaceId: 'space-1' }), PRODUCT_LAUNCH_PLAN, half)
    ).toBe(BROAD_FRAME_MAX_DELAY_MS / 2);
    expect(accessFrameDelayMs(frame('permission.revoked', {}), PRODUCT_LAUNCH_PLAN, half)).toBe(
      BROAD_FRAME_MAX_DELAY_MS / 2
    );
    // A bare `asset.trashed` (an uncertain recipient) is a broad hint for any open file too.
    expect(accessFrameDelayMs(frame('asset.trashed', {}), PRODUCT_LAUNCH_PLAN, half)).toBe(
      BROAD_FRAME_MAX_DELAY_MS / 2
    );
    expect(
      accessFrameDelayMs(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN }), PRODUCT_LAUNCH_PLAN, half)
    ).toBe(BROAD_FRAME_MAX_DELAY_MS / 2);
    // A broad-flagged asset frame (many recipients) takes the long window too.
    expect(
      accessFrameDelayMs(
        frame('permission.revoked', { assetId: PRODUCT_LAUNCH_PLAN, broad: true }),
        PRODUCT_LAUNCH_PLAN,
        half
      )
    ).toBe(BROAD_FRAME_MAX_DELAY_MS / 2);
    // A Space frame asks only when it names the open file's Space (when that is known).
    expect(
      accessFrameDelayMs(frame('permission.revoked', { spaceId: 'space-1' }), PRODUCT_LAUNCH_PLAN, half, 'space-1')
    ).toBe(BROAD_FRAME_MAX_DELAY_MS / 2);
    expect(
      accessFrameDelayMs(frame('permission.revoked', { spaceId: 'space-1' }), PRODUCT_LAUNCH_PLAN, half, 'space-2') === null
    ).toBe(true);
  });

  it('asks for no delay when the frame cannot affect this file', () => {
    const asks = (f: unknown) => accessFrameDelayMs(f, PRODUCT_LAUNCH_PLAN, half) === null;
    expect(asks(frame('permission.revoked', { assetId: 'some-other-asset' }))).toBe(true);
    expect(asks(frame('asset.trashed', { assetId: 'some-other-asset' }))).toBe(true);
    expect(asks(frame('message.created', {}))).toBe(true);
    expect(asks({ type: 'ready' })).toBe(true);
  });
});
