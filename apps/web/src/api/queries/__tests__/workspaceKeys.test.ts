import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import {
  invalidateAssetReads,
  invalidateSettingsReads,
  invalidateSpaceReads,
  workspaceKeys,
} from '../workspaceKeys';

function seededClient(): QueryClient {
  const client = new QueryClient();
  client.setQueryData(workspaceKeys.spaces(1), []);
  client.setQueryData(workspaceKeys.members(1, 'sp-1'), []);
  client.setQueryData(workspaceKeys.assetList(1, { view: 'my_drive' }), { pages: [], pageParams: [] });
  client.setQueryData(workspaceKeys.asset(1, 'a-1'), {});
  client.setQueryData(workspaceKeys.settings(1), {});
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
    expect(invalidated(client, workspaceKeys.spaces(1))).toBe(false);
  });

  it('a settings write refreshes only the settings', async () => {
    const client = seededClient();

    await invalidateSettingsReads(client, 1);

    expect(invalidated(client, workspaceKeys.settings(1))).toBe(true);
    expect(invalidated(client, workspaceKeys.spaces(1))).toBe(false);
  });

  it('keeps one persona epoch apart from the next', async () => {
    const client = seededClient();
    client.setQueryData(workspaceKeys.spaces(2), []);

    await invalidateSpaceReads(client, 1);

    expect(invalidated(client, workspaceKeys.spaces(2))).toBe(false);
  });
});
