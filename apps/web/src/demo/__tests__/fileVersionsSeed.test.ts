// The seeded version histories of door 1 read back through the demo's own routes.
import { describe, expect, test } from 'bun:test';
import { getFileVersionDownload, listFileVersions } from '../../api/clients/fileVersions';
import { createFetchTransport, type FetchLike } from '../../api/http';
import { createDemoRuntime } from '..';
import seeds from '../fixtures/fileVersions.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

describe('seeded file versions', () => {
  const store = new DemoStore();
  const runtime = createDemoRuntime(store);
  runtime.showExampleFiles!();
  const fetch = createDemoFetchWithStore(store) as FetchLike;
  const transport = createFetchTransport({ fetch, baseUrl: '' });

  test('a demo reset keeps them, and a runtime that was not asked has none', () => {
    const asked = new DemoStore();
    createDemoRuntime(asked).showExampleFiles!();
    asked.reset();
    expect(asked.workspaceFiles.versionsByAsset.size).toBe(seeds.length);
    const bare = new DemoStore();
    createDemoRuntime(bare);
    expect(bare.workspaceFiles.versionsByAsset.size).toBe(0);
  });

  test('each history lists by different people, and one version is pinned', async () => {
    let pinned = 0;
    for (const file of seeds) {
      const page = await listFileVersions(transport, file.assetId);
      expect(page.data).toHaveLength(file.versions.length);
      expect(new Set(page.data.map((v) => v.createdBy!.id)).size).toBeGreaterThan(1);
      pinned += page.pinnedCount;
    }
    expect(seeds).toHaveLength(3);
    expect(pinned).toBe(1);
  });

  test('every seeded version downloads the bytes its hash names', async () => {
    for (const file of seeds) {
      for (const version of file.versions) {
        const download = await getFileVersionDownload(transport, file.assetId, version.id);
        const bytes = await (await fetch(download.url)).arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const sha = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
        expect([download.filename, sha, bytes.byteLength]).toEqual([version.filename, version.sha256, download.sizeBytes]);
      }
    }
  });
});
