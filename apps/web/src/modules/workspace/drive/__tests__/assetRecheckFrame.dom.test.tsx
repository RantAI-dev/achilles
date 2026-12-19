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

  it('closes the file when the re-read answers after a trash frame', async () => {
    let refuse = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw refused404();
      return record;
    });
    const fake = await openPlan(runtime);

    refuse = true;
    // A trash frame is broad and spreads over 0–2 s; pin the draw so the close lands fast.
    await withRandom(0.1, async () => {
      act(() => fake.emit(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN })));
      expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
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
    expect(
      accessFrameDelayMs(frame('asset.trashed', { assetId: PRODUCT_LAUNCH_PLAN }), PRODUCT_LAUNCH_PLAN, half)
    ).toBe(BROAD_FRAME_MAX_DELAY_MS / 2);
  });

  it('asks for no delay when the frame cannot affect this file', () => {
    const asks = (f: unknown) => accessFrameDelayMs(f, PRODUCT_LAUNCH_PLAN, half) === null;
    expect(asks(frame('permission.revoked', { assetId: 'some-other-asset' }))).toBe(true);
    expect(asks(frame('asset.trashed', { assetId: 'some-other-asset' }))).toBe(true);
    expect(asks(frame('message.created', {}))).toBe(true);
    expect(asks({ type: 'ready' })).toBe(true);
  });
});
