import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import {
  invalidateAssetReads,
  invalidateEmptyTrashReads,
  invalidateSettingsReads,
  invalidateSpaceReads,
  invalidateStorageReads,
  invalidateTrashReads,
  workspaceKeys,
} from '../workspaceKeys';

function seededClient(): QueryClient {
  const client = new QueryClient();
  client.setQueryData(workspaceKeys.spaces(1), []);
  client.setQueryData(workspaceKeys.members(1, 'sp-1'), []);
  client.setQueryData(workspaceKeys.assetList(1, { view: 'my_drive' }), { pages: [], pageParams: [] });
  client.setQueryData(workspaceKeys.recentPart(1, { view: 'my_drive' }), { pages: [], pageParams: [] });
  client.setQueryData(workspaceKeys.assetList(1, { view: 'trash' }), { pages: [], pageParams: [] });
  client.setQueryData(workspaceKeys.asset(1, 'a-1'), {});
  client.setQueryData(workspaceKeys.settings(1), {});
  client.setQueryData(workspaceKeys.storage(1), {});
  client.setQueryData(workspaceKeys.fileUrl(1, 'a-1', 'v-1', null), 'https://example/a-1');
  client.setQueryData(workspaceKeys.fileUrl(1, 'a-2', 'v-2', null), 'https://example/a-2');
  client.setQueryData(workspaceKeys.fileUrl(1, 'a-1', null, null, 'inline', 'thumbnail'), 'https://example/a-1-thumb');
  client.setQueryData(workspaceKeys.fileUrl(1, 'a-2', null, null, 'inline', 'thumbnail'), 'https://example/a-2-thumb');
  return client;
}

const invalidated = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryState(key)?.isInvalidated;

describe('workspace invalidation', () => {
  it('a Space write refreshes the Space reads and the asset reads', async () => {
    const client = seededClient();

    await invalidateSpaceReads(client, 1);

    expect(invalidated(client, workspaceKeys.spaces(1))).toBe(true);
    expect(invalidated(client, workspaceKeys.members(1, 'sp-1'))).toBe(true);
    expect(invalidated(client, workspaceKeys.assetList(1, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.settings(1))).toBe(false);
  });

  it('an asset write refreshes every asset read and leaves the Spaces alone', async () => {
    const client = seededClient();

    await invalidateAssetReads(client, 1);

    expect(invalidated(client, workspaceKeys.asset(1, 'a-1'))).toBe(true);
    expect(invalidated(client, workspaceKeys.assetList(1, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.recentPart(1, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.assetList(1, { view: 'trash' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.spaces(1))).toBe(false);
  });

  it('a settings write refreshes only the settings', async () => {
    const client = seededClient();

    await invalidateSettingsReads(client, 1);

    expect(invalidated(client, workspaceKeys.settings(1))).toBe(true);
    expect(invalidated(client, workspaceKeys.spaces(1))).toBe(false);
  });

  it('a trash write refreshes the asset reads and the storage figures, and keeps cached file URLs', async () => {
    const client = seededClient();

    await invalidateTrashReads(client, 1);

    expect(invalidated(client, workspaceKeys.assetList(1, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.recentPart(1, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.assetList(1, { view: 'trash' }))).toBe(true);
    expect(invalidated(client, workspaceKeys.asset(1, 'a-1'))).toBe(true);
    expect(invalidated(client, workspaceKeys.storage(1))).toBe(true);
    expect(client.getQueryState(workspaceKeys.fileUrl(1, 'a-1', 'v-1', null))).toBeDefined();
    expect(
      client.getQueryState(workspaceKeys.fileUrl(1, 'a-1', null, null, 'inline', 'thumbnail'))
    ).toBeDefined();
  });

  it('a purge drops the purged file’s cached inline URLs and refreshes storage', async () => {
    const client = seededClient();

    await invalidateTrashReads(client, 1, 'a-1');

    expect(client.getQueryState(workspaceKeys.fileUrl(1, 'a-1', 'v-1', null))).toBeUndefined();
    expect(
      client.getQueryState(workspaceKeys.fileUrl(1, 'a-1', null, null, 'inline', 'thumbnail'))
    ).toBeUndefined();
    expect(client.getQueryState(workspaceKeys.fileUrl(1, 'a-2', 'v-2', null))).toBeDefined();
    expect(
      client.getQueryState(workspaceKeys.fileUrl(1, 'a-2', null, null, 'inline', 'thumbnail'))
    ).toBeDefined();
    expect(invalidated(client, workspaceKeys.storage(1))).toBe(true);
    expect(invalidated(client, workspaceKeys.asset(1, 'a-1'))).toBe(true);
  });

  it('emptying Trash drops every cached inline URL and refreshes storage', async () => {
    const client = seededClient();

    await invalidateEmptyTrashReads(client, 1);

    expect(client.getQueryState(workspaceKeys.fileUrl(1, 'a-1', 'v-1', null))).toBeUndefined();
    expect(
      client.getQueryState(workspaceKeys.fileUrl(1, 'a-1', null, null, 'inline', 'thumbnail'))
    ).toBeUndefined();
    expect(client.getQueryState(workspaceKeys.fileUrl(1, 'a-2', 'v-2', null))).toBeUndefined();
    expect(
      client.getQueryState(workspaceKeys.fileUrl(1, 'a-2', null, null, 'inline', 'thumbnail'))
    ).toBeUndefined();
    expect(invalidated(client, workspaceKeys.storage(1))).toBe(true);
  });

  it('the thumbnail variant keeps its own cache key under the file-urls prefix', () => {
    const file = workspaceKeys.fileUrl(1, 'a-1', null, null);
    const thumbnail = workspaceKeys.fileUrl(1, 'a-1', null, null, 'inline', 'thumbnail');

    // Without the variant segment the thumbnail URL would overwrite the full-size one.
    expect(thumbnail).not.toEqual(file);
    expect(thumbnail[thumbnail.length - 1]).toBe('thumbnail');
    expect(thumbnail.slice(0, workspaceKeys.fileUrls(1).length)).toEqual([...workspaceKeys.fileUrls(1)]);

    const client = seededClient();
    expect(
      client.getQueryData(workspaceKeys.fileUrl(1, 'a-1', null, null, 'inline', 'thumbnail'))
    ).toBe('https://example/a-1-thumb');
    expect(client.getQueryData(file)).toBeUndefined();
  });

  it('keeps one persona epoch apart from the next', async () => {
    const client = seededClient();
    client.setQueryData(workspaceKeys.spaces(2), []);

    await invalidateSpaceReads(client, 1);

    expect(invalidated(client, workspaceKeys.spaces(2))).toBe(false);
  });

  it('the storage figures of one epoch stay apart from the next', async () => {
    const client = seededClient();
    client.setQueryData(workspaceKeys.storage(2), {});

    await invalidateStorageReads(client, 1);

    expect(invalidated(client, workspaceKeys.storage(1))).toBe(true);
    expect(invalidated(client, workspaceKeys.storage(2))).toBe(false);
  });
});
