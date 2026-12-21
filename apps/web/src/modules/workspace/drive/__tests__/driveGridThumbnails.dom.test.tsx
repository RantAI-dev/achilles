// The Drive grid's file thumbnails and file facts: a thumbnail URL is minted only for a card
// near the viewport that has one, a failed image re-mints exactly once, a refused mint falls
// back without re-reading the asset, and type and size come from the file summary.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { envelope, tick, type Route } from '../../../../auth/__tests__/fakeServer';
import { useFeatureTransport, useSessionEpoch } from '../../../../api/RuntimeProvider';
import { getAsset } from '../../../../api/clients/workspace';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { useWorkspaceQueryClient, workspaceKeys } from '../../../../api/queries/workspaceKeys';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { DriveFileGrid } from '../DriveFileGrid';
import { fileSummaryLabel, fileTypeLabel } from '../driveCells';
import type { DriveAssetActions } from '../driveTypes';
import { scriptedMount } from './scriptedMount';

/** What the browser tells the page about what is near the viewport, one box at a time. */
class FakeObserver {
  static byElement = new Map<Element, (entries: { isIntersecting: boolean }[]) => void>();
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(el: Element) {
    FakeObserver.byElement.set(el, this.callback);
  }
  disconnect() {}
  unobserve() {}
}

/** Brings one card's stage near the viewport, as scrolling it into view would. */
function showNear(assetId: string) {
  const el = document.querySelector(`[data-drive-thumbnail="${assetId}"]`);
  const callback = el ? FakeObserver.byElement.get(el) : undefined;
  act(() => callback?.([{ isIntersecting: true }]));
}

beforeEach(() => {
  FakeObserver.byElement = new Map();
  globalThis.IntersectionObserver = FakeObserver as never;
});

afterEach(() => {
  cleanup();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
});

const access = { role: 'owner', canRename: true, canMove: true, canShare: true, canDuplicate: true } as const;

function fileAsset(
  id: string,
  title: string,
  summary: { contentType: string; sizeBytes: number; hasThumbnail: boolean; currentVersionId?: string },
): AssetResponse {
  return {
    id,
    kind: 'file',
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex Owner' },
    space: null,
    aiExcluded: false,
    spaceScope: 'my_drive',
    access: { ...access },
    // A summary always names its current version now; a fixture that does not care gets a stand-in id.
    fileSummary: { ...summary, currentVersionId: summary.currentVersionId ?? 'version-1' },
    currentVersion: null,
  };
}

function docAsset(id: string, title: string): AssetResponse {
  return {
    id,
    kind: 'doc',
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex Owner' },
    space: null,
    aiExcluded: false,
    spaceScope: 'my_drive',
    access: { ...access },
    fileSummary: null,
    currentVersion: null,
  };
}

const actions: DriveAssetActions = {
  open: () => {},
  toggleStar: () => {},
  share: () => {},
  linkToProject: () => {},
  moveToSpace: () => {},
  rename: () => {},
  duplicate: () => {},
  download: () => {},
  trash: () => {},
  toggleAiExclusion: () => {},
};

function gridElement(assets: AssetResponse[], extra?: ReactNode) {
  return (
    <TooltipProvider>
      {extra}
      <DriveFileGrid
        assets={assets}
        baseRecords={[]}
        actions={actions}
        showProjects={false}
        projectMap={new Map()}
        projectIdsFor={() => []}
        usersById={new Map()}
        currentUserId="user-1"
      />
    </TooltipProvider>
  );
}

function mountGrid(assets: AssetResponse[], routes: Record<string, Route>, extra?: ReactNode) {
  return scriptedMount(gridElement(assets, extra), routes);
}

/** The thumbnail mints the scripted server has answered, for one asset. */
const thumbnailMints = (calls: { key: string }[], assetId: string) =>
  calls.filter((c) => c.key.includes(`/assets/${assetId}/download`) && c.key.includes('variant=thumbnail'));

/** A thumbnail download answer with a fresh URL on every mint. */
function thumbnailRoute(assetId: string, counter: { n: number }): Route {
  return () => {
    counter.n += 1;
    return Response.json({
      url: `https://files.test/${assetId}-${counter.n}.png`,
      expiresAt: '2026-01-01T00:05:00.000Z',
      filename: `${assetId}.png`,
      contentType: 'image/png',
      sizeBytes: 1536,
    });
  };
}

const downloadKey = (assetId: string) =>
  `GET /v1/workspace/assets/${assetId}/download?variant=thumbnail&disposition=inline`;

describe('Drive grid thumbnails', () => {
  it('mints a thumbnail only for a card near the viewport that has one', async () => {
    const near = fileAsset('asset-near', 'near.png', { contentType: 'image/png', sizeBytes: 1536, hasThumbnail: true });
    const far = fileAsset('asset-far', 'far.png', { contentType: 'image/png', sizeBytes: 1536, hasThumbnail: true });
    const bare = fileAsset('asset-bare', 'bare.png', { contentType: 'image/png', sizeBytes: 1536, hasThumbnail: false });
    const { calls } = mountGrid([near, far, bare], {
      [downloadKey('asset-near')]: thumbnailRoute('asset-near', { n: 0 }),
      [downloadKey('asset-far')]: thumbnailRoute('asset-far', { n: 0 }),
      [downloadKey('asset-bare')]: thumbnailRoute('asset-bare', { n: 0 }),
    });
    await screen.findByText('near.png');
    await tick(30);

    // Nothing has scrolled near yet: no card mints, whatever it holds.
    expect(thumbnailMints(calls, 'asset-near')).toHaveLength(0);
    expect(thumbnailMints(calls, 'asset-far')).toHaveLength(0);

    showNear('asset-near');
    const stage = document.querySelector('[data-drive-thumbnail="asset-near"]');
    await waitFor(() => expect(stage?.querySelectorAll('img')).toHaveLength(1));
    expect(thumbnailMints(calls, 'asset-near')).toHaveLength(1);
    expect(thumbnailMints(calls, 'asset-far')).toHaveLength(0);
    // A file with no thumbnail never mints and never grows a thumbnail stage.
    expect(thumbnailMints(calls, 'asset-bare')).toHaveLength(0);
    expect(document.querySelectorAll('[data-drive-thumbnail="asset-bare"]')).toHaveLength(0);
  });

  it('re-mints exactly once when the image fails to load, then shows the type icon', async () => {
    const counter = { n: 0 };
    const asset = fileAsset('asset-flaky', 'flaky.png', {
      contentType: 'image/png',
      sizeBytes: 1536,
      hasThumbnail: true,
    });
    const { calls } = mountGrid([asset], { [downloadKey('asset-flaky')]: thumbnailRoute('asset-flaky', counter) });
    await screen.findByText('flaky.png');
    showNear('asset-flaky');
    const stage = document.querySelector('[data-drive-thumbnail="asset-flaky"]');
    await waitFor(() => expect(stage?.querySelectorAll('img')).toHaveLength(1));

    // The first signed URL is expired: the image errors and the card re-mints once.
    fireEvent.error(stage!.querySelector('img')!);
    await waitFor(() => expect(thumbnailMints(calls, 'asset-flaky')).toHaveLength(2));
    await waitFor(() => expect(stage?.querySelector('img')?.getAttribute('src')).toContain('asset-flaky-2'));

    // The second image fails too: the type icon stands in, and nothing mints again.
    fireEvent.error(stage!.querySelector('img')!);
    await waitFor(() => expect(stage?.querySelectorAll('img')).toHaveLength(0));
    expect(stage?.querySelectorAll('svg')).toHaveLength(1);
    await tick(30);
    expect(thumbnailMints(calls, 'asset-flaky')).toHaveLength(2);
  });

  it('drops the old thumbnail and shows the type icon when the re-mint is refused', async () => {
    const counter = { n: 0 };
    const asset = fileAsset('asset-refused-remint', 'refused-remint.png', {
      contentType: 'image/png',
      sizeBytes: 1536,
      hasThumbnail: true,
    });
    const route: Route = () => {
      counter.n += 1;
      if (counter.n > 1) return envelope(403, 'permission_denied');
      return Response.json({
        url: 'https://files.test/asset-refused-remint-1.png',
        expiresAt: '2026-01-01T00:05:00.000Z',
        filename: 'asset-refused-remint.png',
        contentType: 'image/png',
        sizeBytes: 1536,
      });
    };
    const { calls } = mountGrid([asset], { [downloadKey('asset-refused-remint')]: route });
    await screen.findByText('refused-remint.png');
    showNear('asset-refused-remint');
    const stage = document.querySelector('[data-drive-thumbnail="asset-refused-remint"]');
    await waitFor(() => expect(stage?.querySelectorAll('img')).toHaveLength(1));
    expect(stage?.querySelector('img')?.getAttribute('src')).toContain('asset-refused-remint-1');

    // The signed URL expired, and the one re-mint is refused: the old URL must not stay.
    fireEvent.error(stage!.querySelector('img')!);
    await waitFor(() => expect(stage?.querySelectorAll('img')).toHaveLength(0));
    expect(stage?.querySelectorAll('svg')).toHaveLength(1);
    expect(thumbnailMints(calls, 'asset-refused-remint')).toHaveLength(2);
    await tick(30);
    expect(thumbnailMints(calls, 'asset-refused-remint')).toHaveLength(2);
  });

  it('keeps a shown thumbnail when a background refetch fails, then takes the new URL', async () => {
    const stage = { n: 0 };
    const asset = fileAsset('asset-latch', 'latch.png', {
      contentType: 'image/png',
      sizeBytes: 1536,
      hasThumbnail: true,
    });
    const route: Route = () => {
      stage.n += 1;
      if (stage.n === 2) return envelope(403, 'permission_denied');
      return Response.json({
        url: `https://files.test/asset-latch-${stage.n}.png`,
        expiresAt: '2026-01-01T00:05:00.000Z',
        filename: 'asset-latch.png',
        contentType: 'image/png',
        sizeBytes: 1536,
      });
    };
    const clientRef: { current: QueryClient | null } = { current: null };
    const { calls } = mountGrid([asset], { [downloadKey('asset-latch')]: route }, <QueryClientProbe clientRef={clientRef} />);
    await screen.findByText('latch.png');
    showNear('asset-latch');
    const stageEl = document.querySelector('[data-drive-thumbnail="asset-latch"]');
    await waitFor(() => expect(stageEl?.querySelectorAll('img')).toHaveLength(1));
    expect(stageEl?.querySelector('img')?.getAttribute('src')).toContain('asset-latch-1');

    const thumbnailKey = () =>
      clientRef.current
        ?.getQueryCache()
        .findAll({ queryKey: ['workspace'] })
        .find((q) => q.queryKey.includes('asset-latch') && q.queryKey.includes('thumbnail'))?.queryKey;
    const refetchInBackground = async () => {
      await act(async () => {
        await clientRef.current?.invalidateQueries({ queryKey: thumbnailKey() });
      });
    };

    // A background refetch (not an image error) is refused: the good image already on
    // screen stays, because the retained URL is still the shown one.
    await refetchInBackground();
    await tick(30);
    expect(thumbnailMints(calls, 'asset-latch')).toHaveLength(2);
    expect(stageEl?.querySelectorAll('img')).toHaveLength(1);
    expect(stageEl?.querySelector('img')?.getAttribute('src')).toContain('asset-latch-1');
    expect(stageEl?.querySelectorAll('svg')).toHaveLength(0);

    // The next background refetch succeeds: the card takes the fresh URL.
    await refetchInBackground();
    await waitFor(() => expect(stageEl?.querySelector('img')?.getAttribute('src')).toContain('asset-latch-3'));
    expect(stageEl?.querySelectorAll('img')).toHaveLength(1);
    await tick(30);
    expect(thumbnailMints(calls, 'asset-latch')).toHaveLength(3);
  });
});

/** Hands the test the mounted query client, so a background refetch can be driven directly. */
function QueryClientProbe({ clientRef }: { clientRef: { current: QueryClient | null } }) {
  clientRef.current = useWorkspaceQueryClient();
  return null;
}

/** Reads one asset detail, so a refused thumbnail mint that invalidated the read would show. */
function AssetReadProbe({ assetId }: { assetId: string }) {
  const transport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  useQuery(
    {
      queryKey: workspaceKeys.asset(epoch, assetId),
      queryFn: ({ signal }) => getAsset(transport, assetId, signal),
    },
    queryClient,
  );
  return null;
}

describe('Drive grid thumbnail refusals and file facts', () => {
  it('falls back to the type icon on a refused mint without re-reading the asset', async () => {
    const asset = fileAsset('asset-refused', 'refused.png', {
      contentType: 'image/png',
      sizeBytes: 1536,
      hasThumbnail: true,
    });
    const detailKey = 'GET /v1/workspace/assets/asset-refused';
    const { calls } = mountGrid(
      [asset],
      {
        [downloadKey('asset-refused')]: () => envelope(403, 'permission_denied'),
        [detailKey]: () => Response.json(asset),
      },
      <AssetReadProbe assetId="asset-refused" />,
    );
    await screen.findByText('refused.png');
    await waitFor(() => expect(calls.filter((c) => c.key === detailKey)).toHaveLength(1));

    showNear('asset-refused');
    const stage = document.querySelector('[data-drive-thumbnail="asset-refused"]');
    await waitFor(() => expect(thumbnailMints(calls, 'asset-refused')).toHaveLength(1));
    await waitFor(() => expect(stage?.querySelectorAll('svg')).toHaveLength(1));
    expect(stage?.querySelectorAll('img')).toHaveLength(0);
    await tick(30);
    // The refusal stayed on this card: the asset itself was not read again.
    expect(calls.filter((c) => c.key === detailKey)).toHaveLength(1);
  });

  it('shows the file type and size from the file summary, and nothing extra on a doc', async () => {
    const file = fileAsset('asset-facts', 'facts.png', {
      contentType: 'image/png',
      sizeBytes: 1536,
      hasThumbnail: false,
    });
    const doc = docAsset('asset-doc', 'Plain doc');
    mountGrid([file, doc], {});
    expect(await screen.findByText('PNG · 1.5 KB')).toBeTruthy();
    expect(screen.queryAllByText('PNG · 1.5 KB')).toHaveLength(1);
    const docCard = screen.getByText('Plain doc').closest('div.group.rounded-lg');
    expect(docCard?.textContent).not.toContain('KB');
    expect(docCard?.textContent).not.toContain('PNG');
  });

  it('labels extensionless, trailing-dot, hidden and long-extension names as File', async () => {
    expect(fileTypeLabel(null, 'README')).toBe('File');
    expect(fileTypeLabel(null, 'report.')).toBe('File');
    expect(fileTypeLabel(null, '.env')).toBe('File');
    expect(fileTypeLabel(null, 'photo.averylongextension')).toBe('File');
    expect(fileTypeLabel(null, 'notes.md')).toBe('MD');
    expect(fileTypeLabel('application/octet-stream', 'archive.tar.gz')).toBe('GZ');
    expect(
      fileSummaryLabel({ contentType: '', sizeBytes: 1536, hasThumbnail: false, currentVersionId: 'version-1' }, 'report.')
    ).toBe('File · 1.5 KB');

    const dotty = fileAsset('asset-dotty', 'report.', {
      contentType: '',
      sizeBytes: 1536,
      hasThumbnail: false,
    });
    mountGrid([dotty], {});
    const meta = await screen.findByText('File · 1.5 KB');
    expect(meta.className).toContain('truncate');
  });

  it('mints a new thumbnail when the list row names a new current version', async () => {
    const counter = { n: 0 };
    const summary = { contentType: 'image/png', sizeBytes: 1536, hasThumbnail: true };
    const mounted = mountGrid([fileAsset('asset-versioned', 'versioned.png', { ...summary, currentVersionId: 'version-1' })], {
      [downloadKey('asset-versioned')]: thumbnailRoute('asset-versioned', counter),
    });
    await screen.findByText('versioned.png');
    showNear('asset-versioned');
    const stage = document.querySelector('[data-drive-thumbnail="asset-versioned"]');
    await waitFor(() => expect(stage?.querySelector('img')?.getAttribute('src')).toContain('asset-versioned-1'));
    expect(thumbnailMints(mounted.calls, 'asset-versioned')).toHaveLength(1);

    // The same file, replaced: the list answer now names version 2, so the card must
    // mint again instead of keeping version 1's picture from the cache.
    mounted.rerender(gridElement([fileAsset('asset-versioned', 'versioned.png', { ...summary, currentVersionId: 'version-2' })]));
    await waitFor(() => expect(thumbnailMints(mounted.calls, 'asset-versioned')).toHaveLength(2));
    await waitFor(() => expect(stage?.querySelector('img')?.getAttribute('src')).toContain('asset-versioned-2'));
  });

  it('still mints for a row from an older server that carries no version id', async () => {
    const counter = { n: 0 };
    const asset = fileAsset('asset-older', 'older.png', {
      contentType: 'image/png',
      sizeBytes: 1536,
      hasThumbnail: true,
    });
    // A server predating the required field sends no version id on the row.
    delete (asset.fileSummary as { currentVersionId?: string }).currentVersionId;
    const { calls } = mountGrid([asset], { [downloadKey('asset-older')]: thumbnailRoute('asset-older', counter) });
    await screen.findByText('older.png');
    showNear('asset-older');
    const stage = document.querySelector('[data-drive-thumbnail="asset-older"]');
    await waitFor(() => expect(stage?.querySelector('img')?.getAttribute('src')).toContain('asset-older-1'));
    expect(thumbnailMints(calls, 'asset-older')).toHaveLength(1);
  });
});
