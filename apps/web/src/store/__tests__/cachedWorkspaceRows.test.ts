import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { AssetResponse, SpaceResponse } from '../../api/clients/workspace';
import { workspaceKeys } from '../../api/queries/workspaceKeys';
import type { AiExcludedFolder, WorkspaceSpace } from '../../types/achilles';
import { resetAssetContent, setAssetContent } from '../assetContent';
import {
  budgetTopicAnswer,
  mapAsset,
  mentionedAssetDetail,
  readCachedWorkspaceRows,
  resolveAssetOwnerName,
  serverRetrievalCheck,
} from '../cachedWorkspaceRows';

const EPOCH = 3;

function spaceRow(patch: Partial<SpaceResponse>): SpaceResponse {
  return {
    id: 'space-1',
    name: 'Company handbook',
    description: '',
    visibility: 'company',
    defaultAccess: 'view',
    teamId: null,
    icon: 'book',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    access: { role: 'viewer', canManage: false, canCreateAssets: false },
    ...patch,
  };
}

function assetRow(patch: Partial<AssetResponse>): AssetResponse {
  const row: AssetResponse = {
    id: 'asset-1',
    kind: 'doc',
    title: 'Employee handbook',
    owner: { id: 'u-owner', displayName: 'Owner' },
    space: { id: 'space-1', name: 'Company handbook' },
    aiExcluded: false,
    spaceScope: 'visible_space',
    isStarred: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    access: { role: 'viewer', canRename: false, canMove: false, canShare: false, canDuplicate: true },
    ...patch,
  };
  if (patch.spaceScope === undefined) {
    row.spaceScope = row.space ? 'visible_space' : 'hidden_space';
  }
  return row;
}

/** A pre-flag row: no explicit AI metadata at all, as an older server would send. */
function legacyRow(patch: Partial<AssetResponse>): AssetResponse {
  const row = { ...assetRow(patch) } as Partial<AssetResponse>;
  delete row.aiExcluded;
  delete row.spaceScope;
  return row as AssetResponse;
}

const space = (patch: Partial<WorkspaceSpace>): WorkspaceSpace => ({
  id: 'space-1',
  name: 'Company handbook',
  description: '',
  visibility: 'company',
  defaultAccess: 'view',
  managerIds: [],
  icon: 'book',
  ...patch,
});

function stampQuery(
  client: QueryClient,
  key: readonly unknown[],
  patch: Record<string, unknown>
) {
  const query = client.getQueryCache().find({ queryKey: key });
  if (!query) throw new Error(`no cached query for ${JSON.stringify(key)}`);
  query.setState({ ...query.state, ...patch });
}

const excluded: AiExcludedFolder[] = [
  { id: 'f-1', name: 'Legal & Contracts', department: 'Legal', itemCount: 1, excluded: true },
];

describe('readCachedWorkspaceRows', () => {
  it('reads listed Spaces and assets from the query cache, de-duplicated', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(workspaceKeys.spaces(EPOCH), [spaceRow({})]);
    client.setQueryData(
      workspaceKeys.assetList(EPOCH, { view: 'my_drive' }),
      { pages: [{ data: [assetRow({})], nextCursor: null }], pageParams: [null] }
    );
    client.setQueryData(workspaceKeys.asset(EPOCH, 'asset-1'), assetRow({}));
    client.setQueryData(
      workspaceKeys.recentPart(EPOCH, { view: 'space', spaceId: 'space-1' }),
      { data: [assetRow({}), assetRow({ id: 'asset-2', title: 'Second' })], nextCursor: null }
    );

    const rows = readCachedWorkspaceRows(client, EPOCH);
    expect(rows.spaces.map((s) => s.id)).toEqual(['space-1']);
    expect(rows.assets.map((a) => a.id)).toEqual(['asset-1', 'asset-2']);
    expect(rows.assets[0].spaceId).toBe('space-1');
    expect(rows.assets[0].ownerId).toBe('u-owner');
  });

  it('ignores a detail query that resolved and then rejected on refetch', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = workspaceKeys.asset(EPOCH, 'asset-1');
    client.setQueryData(key, assetRow({}));
    expect(readCachedWorkspaceRows(client, EPOCH).assets.map((a) => a.id)).toEqual(['asset-1']);

    await expect(
      client.fetchQuery({
        queryKey: key,
        queryFn: async () => {
          throw new Error('gone');
        },
      })
    ).rejects.toThrow('gone');
    expect(client.getQueryCache().find({ queryKey: key })?.state.status).toBe('error');
    expect(readCachedWorkspaceRows(client, EPOCH).assets).toEqual([]);
  });

  it('drops a listed asset whose later detail read was refused', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.assetList(EPOCH, { view: 'my_drive' });
    client.setQueryData(listKey, {
      pages: [{ data: [assetRow({})], nextCursor: null }],
      pageParams: [null],
    });
    stampQuery(client, listKey, { dataUpdatedAt: 1000 });
    const detailKey = workspaceKeys.asset(EPOCH, 'asset-1');
    client.setQueryData(detailKey, assetRow({}));
    stampQuery(client, detailKey, {
      status: 'error',
      error: new Error('gone'),
      errorUpdatedAt: 2000,
    });

    expect(readCachedWorkspaceRows(client, EPOCH).assets).toEqual([]);
  });

  it('keeps an asset supplied again by a list refetched after its detail refusal', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.assetList(EPOCH, { view: 'my_drive' });
    client.setQueryData(listKey, {
      pages: [{ data: [assetRow({})], nextCursor: null }],
      pageParams: [null],
    });
    stampQuery(client, listKey, { dataUpdatedAt: 1000 });
    const detailKey = workspaceKeys.asset(EPOCH, 'asset-1');
    client.setQueryData(detailKey, assetRow({}));
    stampQuery(client, detailKey, {
      status: 'error',
      error: new Error('gone'),
      errorUpdatedAt: 2000,
    });
    stampQuery(client, listKey, { dataUpdatedAt: 3000 });

    expect(readCachedWorkspaceRows(client, EPOCH).assets.map((a) => a.id)).toEqual(['asset-1']);
  });

  it('drops a listed Space whose later detail read was refused', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.spaces(EPOCH);
    client.setQueryData(listKey, [spaceRow({})]);
    stampQuery(client, listKey, { dataUpdatedAt: 1000 });
    const detailKey = workspaceKeys.space(EPOCH, 'space-1');
    client.setQueryData(detailKey, spaceRow({}));
    stampQuery(client, detailKey, {
      status: 'error',
      error: new Error('gone'),
      errorUpdatedAt: 2000,
    });

    expect(readCachedWorkspaceRows(client, EPOCH).spaces).toEqual([]);
  });

  it('keeps a Space supplied again by a list refetched after its detail refusal', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.spaces(EPOCH);
    client.setQueryData(listKey, [spaceRow({})]);
    stampQuery(client, listKey, { dataUpdatedAt: 1000 });
    const detailKey = workspaceKeys.space(EPOCH, 'space-1');
    client.setQueryData(detailKey, spaceRow({}));
    stampQuery(client, detailKey, {
      status: 'error',
      error: new Error('gone'),
      errorUpdatedAt: 2000,
    });
    stampQuery(client, listKey, { dataUpdatedAt: 3000 });

    expect(readCachedWorkspaceRows(client, EPOCH).spaces.map((s) => s.id)).toEqual(['space-1']);
  });

  it('refuses files of a Space whose list query rejected on refetch', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.spaces(EPOCH);
    client.setQueryData(listKey, [spaceRow({})]);
    await expect(
      client.fetchQuery({
        queryKey: listKey,
        queryFn: async () => {
          throw new Error('gone');
        },
      })
    ).rejects.toThrow('gone');
    client.setQueryData(workspaceKeys.asset(EPOCH, 'asset-1'), assetRow({}));

    const rows = readCachedWorkspaceRows(client, EPOCH);
    expect(rows.spaces).toEqual([]);
    expect(rows.assets.map((a) => a.id)).toEqual(['asset-1']);
    expect(serverRetrievalCheck(rows.assets[0], rows.spaces, [])).toEqual({
      allowed: false,
      reason: 'no_space_access',
    });
  });

  it('excludes trashed assets', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(
      workspaceKeys.asset(EPOCH, 'asset-1'),
      assetRow({ trashedAt: '2026-01-03T00:00:00.000Z' })
    );
    expect(readCachedWorkspaceRows(client, EPOCH).assets).toEqual([]);
  });

  it('lets the newest read of a row win over an older live list when it was trashed', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.assetList(EPOCH, { view: 'my_drive' });
    client.setQueryData(listKey, {
      pages: [{ data: [assetRow({})], nextCursor: null }],
      pageParams: [null],
    });
    stampQuery(client, listKey, { dataUpdatedAt: 1000 });
    const detailKey = workspaceKeys.asset(EPOCH, 'asset-1');
    client.setQueryData(
      detailKey,
      assetRow({ trashedAt: '2026-01-03T00:00:00.000Z' })
    );
    stampQuery(client, detailKey, { dataUpdatedAt: 2000 });

    expect(readCachedWorkspaceRows(client, EPOCH).assets).toEqual([]);

    stampQuery(client, listKey, { dataUpdatedAt: 3000 });
    expect(readCachedWorkspaceRows(client, EPOCH).assets.map((a) => a.id)).toEqual(['asset-1']);
  });

  it('lets a newer Space detail win over an older list copy', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = workspaceKeys.spaces(EPOCH);
    client.setQueryData(listKey, [spaceRow({ name: 'Product' })]);
    stampQuery(client, listKey, { dataUpdatedAt: 1000 });
    const detailKey = workspaceKeys.space(EPOCH, 'space-1');
    client.setQueryData(
      detailKey,
      spaceRow({ name: 'Legal', access: { role: 'none', canManage: false, canCreateAssets: false } })
    );
    stampQuery(client, detailKey, { dataUpdatedAt: 2000 });
    client.setQueryData(workspaceKeys.asset(EPOCH, 'asset-1'), assetRow({}));

    const rows = readCachedWorkspaceRows(client, EPOCH);
    expect(rows.spaces.map((s) => s.name)).toEqual(['Legal']);
    expect(rows.assets).toEqual([]);
  });

  it('drops assets whose Space the server lists with no viewer standing', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(workspaceKeys.spaces(EPOCH), [
      spaceRow({ access: { role: 'none', canManage: false, canCreateAssets: false } }),
    ]);
    client.setQueryData(workspaceKeys.asset(EPOCH, 'asset-1'), assetRow({}));

    expect(readCachedWorkspaceRows(client, EPOCH).assets).toEqual([]);
  });
});

describe('mapAsset least-revealing defaults', () => {
  it('defaults fields with no server counterpart to the least revealing value', () => {
    const mapped = mapAsset(assetRow({}));
    expect(mapped.linkAccess).toBe('private');
    expect(mapped.templateKind).toBeUndefined();
    expect(mapped.guests).toEqual([]);
  });

  it('carries templateKind from the content layer', () => {
    const budget = mapAsset(
      assetRow({ id: '461c34b1-cc61-5594-941f-bcff5bc1d770', kind: 'sheet', title: 'Q4 Marketing Budget' })
    );
    expect(budget.templateKind).toBe('budget');
  });

  it('refuses a per-file AI-excluded file even with folder rules off', () => {
    const hr = mapAsset(
      assetRow({
        id: '8c8ec940-719b-5212-a287-45babe110307',
        title: 'HR Compensation Guidelines',
        space: { id: 'space-1', name: 'Leadership' },
      })
    );
    expect(serverRetrievalCheck(hr, [space({ name: 'Leadership' })], [])).toEqual({
      allowed: false,
      reason: 'confidential_excluded',
    });
    // A listed file with no content entry but an explicit server `false` is retrievable.
    const noEntry = mapAsset(assetRow({}));
    expect(noEntry.aiExcluded).toBe(false);
    expect(serverRetrievalCheck(noEntry, [space({})], [])).toEqual({ allowed: true });
    // A row with no explicit flag at all has unknown exclusion, so it is excluded.
    const unknown = mapAsset(legacyRow({}));
    expect(unknown.aiExcluded).toBe(true);
    expect(serverRetrievalCheck(unknown, [space({})], [])).toEqual({
      allowed: false,
      reason: 'confidential_excluded',
    });
    // A content entry that does not exclude the file leaves it retrievable.
    const plain = mapAsset(
      assetRow({ id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c', title: 'Team Onboarding Guide' })
    );
    expect(serverRetrievalCheck(plain, [space({})], [])).toEqual({ allowed: true });
  });

  it('keeps a file with no seeded entry excluded after a runtime content entry is written', () => {
    try {
      // Link-to-project and create-file write entries like these for server files. An explicit
      // server `false` decides: a runtime entry without an exclusion flag leaves it retrievable,
      // and one with the flag excludes it.
      setAssetContent('server-only-file', { projectIds: ['p1'] });
      const linked = mapAsset(assetRow({ id: 'server-only-file', title: 'Blank document' }));
      expect(linked.projectIds).toEqual(['p1']);
      expect(linked.aiExcluded).toBe(false);
      expect(serverRetrievalCheck(linked, [space({})], [])).toEqual({ allowed: true });

      setAssetContent('server-only-file', { description: 'Blank document' });
      const described = mapAsset(assetRow({ id: 'server-only-file', title: 'Blank document' }));
      expect(described.aiExcluded).toBe(false);
      expect(serverRetrievalCheck(described, [space({})], [])).toEqual({ allowed: true });

      setAssetContent('server-only-file', { aiExcluded: true });
      const excluded = mapAsset(assetRow({ id: 'server-only-file', title: 'Blank document' }));
      expect(excluded.aiExcluded).toBe(true);
      expect(serverRetrievalCheck(excluded, [space({})], [])).toEqual({
        allowed: false,
        reason: 'confidential_excluded',
      });

      // A row carrying no explicit flag stays excluded whatever runtime entry is written.
      const unknown = mapAsset(legacyRow({ id: 'server-only-file', title: 'Blank document' }));
      expect(unknown.aiExcluded).toBe(true);
      expect(serverRetrievalCheck(unknown, [space({})], [])).toEqual({
        allowed: false,
        reason: 'confidential_excluded',
      });
    } finally {
      resetAssetContent();
    }
  });

  it('never lets a runtime patch clear a seeded AI exclusion', () => {
    const hrId = '8c8ec940-719b-5212-a287-45babe110307';
    const seededId = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
    try {
      setAssetContent(hrId, { projectIds: [] });
      expect(mapAsset(assetRow({ id: hrId })).aiExcluded).toBe(true);
      setAssetContent(hrId, { aiExcluded: false });
      const hr = mapAsset(assetRow({ id: hrId, title: 'HR Compensation Guidelines' }));
      expect(hr.aiExcluded).toBe(true);
      expect(serverRetrievalCheck(hr, [space({})], [])).toEqual({
        allowed: false,
        reason: 'confidential_excluded',
      });

      // A seeded allowed file stays retrievable whatever runtime writes to its entry.
      setAssetContent(seededId, { description: 'Patched at runtime.' });
      const plain = mapAsset(assetRow({ id: seededId, title: 'Team Onboarding Guide' }));
      expect(plain.aiExcluded).toBe(false);
      expect(serverRetrievalCheck(plain, [space({})], [])).toEqual({ allowed: true });
      // A runtime write may add an exclusion, never remove one.
      setAssetContent(seededId, { aiExcluded: true });
      expect(
        serverRetrievalCheck(mapAsset(assetRow({ id: seededId })), [space({})], [])
      ).toEqual({ allowed: false, reason: 'confidential_excluded' });
    } finally {
      resetAssetContent();
    }
  });
});

describe('serverRetrievalCheck', () => {
  it('allows a listed file in a listed Space', () => {
    const asset = mapAsset(
      assetRow({ id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c', title: 'Team Onboarding Guide' })
    );
    expect(serverRetrievalCheck(asset, [space({})], [])).toEqual({ allowed: true });
  });

  it('denies a file whose Space is not listed for this person', () => {
    const asset = mapAsset(assetRow({}));
    expect(serverRetrievalCheck(asset, [], [])).toEqual({
      allowed: false,
      reason: 'no_space_access',
    });
  });

  it('does not treat a company-visible Space as secret because of its name', () => {
    const asset = mapAsset(
      assetRow({
        id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c',
        title: 'Team Onboarding Guide',
        space: { id: 'space-1', name: 'Leadership Strategy' },
      })
    );
    expect(
      serverRetrievalCheck(asset, [space({ name: 'Leadership Strategy', visibility: 'company' })], [])
    ).toEqual({ allowed: true });
  });

  it('fails closed when a folder rule is active and the row Space is unknown', () => {
    const leadershipRule: AiExcludedFolder[] = [
      { id: 'f-2', name: 'Leadership', department: 'Leadership', itemCount: 1, excluded: true },
    ];
    // A seeded allowed file (content entry present) read through a direct grant: the server
    // fills no Space for a non-viewer, so folder checks see no Space name to match.
    const hidden = mapAsset(
      assetRow({ id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c', title: 'Team Onboarding Guide', space: null })
    );
    expect(hidden.spaceId).toBeUndefined();
    expect(serverRetrievalCheck(hidden, [], leadershipRule)).toEqual({
      allowed: false,
      reason: 'folder_excluded',
    });
    // The same file with its Space visible is judged by that Space, not refused blindly.
    const visible = mapAsset(
      assetRow({ id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c', title: 'Team Onboarding Guide' })
    );
    expect(serverRetrievalCheck(visible, [space({})], leadershipRule)).toEqual({ allowed: true });
  });

  it('keeps a seeded file under its folder rule after a runtime folder write', () => {
    const wikiRule: AiExcludedFolder[] = [
      { id: 'f-3', name: 'Company Wiki', department: '', itemCount: 1, excluded: true },
    ];
    const seededId = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
    try {
      setAssetContent(seededId, { folder: 'Scratch' });
      const moved = mapAsset(assetRow({ id: seededId, title: 'Team Onboarding Guide' }));
      expect(moved.folder).toBe('Scratch');
      expect(serverRetrievalCheck(moved, [space({})], wikiRule)).toEqual({
        allowed: false,
        reason: 'folder_excluded',
      });
    } finally {
      resetAssetContent();
    }
  });

  it('marks a hidden-Space row as hidden, never My Drive, and judges it by any active rule', () => {
    const rule: AiExcludedFolder[] = [
      { id: 'f-9', name: 'Legal & Contracts', department: 'Legal', itemCount: 1, excluded: true },
    ];
    // A direct grant into a hidden private Space: no Space on the row, scope proves it is
    // not My Drive. Allowed with no rule active, refused while any rule is active.
    const granted = mapAsset(
      assetRow({ id: 'server-only-file', title: 'Grant notes', space: null, spaceScope: 'hidden_space' })
    );
    expect(granted.spaceScope).toBe('hidden_space');
    expect(granted.spaceId).toBeUndefined();
    expect(serverRetrievalCheck(granted, [], [])).toEqual({ allowed: true });
    expect(serverRetrievalCheck(granted, [], rule)).toEqual({
      allowed: false,
      reason: 'folder_excluded',
    });
    // The person's own file in a Space they left reads the same way.
    const own = mapAsset(
      assetRow({ id: 'another-server-file', title: 'Left behind', space: null, spaceScope: 'hidden_space' })
    );
    expect(serverRetrievalCheck(own, [], [])).toEqual({ allowed: true });
    expect(serverRetrievalCheck(own, [], rule)).toEqual({
      allowed: false,
      reason: 'folder_excluded',
    });
  });

  it('allows a proven My Drive row while an unrelated rule is active', () => {
    const rule: AiExcludedFolder[] = [
      { id: 'f-9', name: 'Legal & Contracts', department: 'Legal', itemCount: 1, excluded: true },
    ];
    const mine = mapAsset(
      assetRow({ id: 'server-only-file', title: 'Personal notes', space: null, spaceScope: 'my_drive' })
    );
    expect(mine.spaceScope).toBe('my_drive');
    expect(serverRetrievalCheck(mine, [], rule)).toEqual({ allowed: true });
    expect(serverRetrievalCheck(mine, [], [])).toEqual({ allowed: true });
    // A rule that actually matches the file folder still excludes a My Drive file.
    try {
      setAssetContent('server-only-file', { folder: 'Legal & Contracts', aiExcluded: false });
      const filed = mapAsset(
        assetRow({ id: 'server-only-file', title: 'Personal notes', space: null, spaceScope: 'my_drive' })
      );
      expect(serverRetrievalCheck(filed, [], rule)).toEqual({
        allowed: false,
        reason: 'folder_excluded',
      });
    } finally {
      resetAssetContent();
    }
  });

  it('denies an explicitly AI-excluded server file even with no folder rules', () => {
    const asset = mapAsset(assetRow({ id: 'server-only-file', aiExcluded: true }));
    expect(asset.aiExcluded).toBe(true);
    expect(serverRetrievalCheck(asset, [space({})], [])).toEqual({
      allowed: false,
      reason: 'confidential_excluded',
    });
  });

  it('fails closed on internally inconsistent scope metadata', () => {
    const inconsistent = [
      assetRow({ spaceScope: 'visible_space', space: null }),
      assetRow({ spaceScope: 'my_drive' }),
      assetRow({ spaceScope: 'hidden_space' }),
      legacyRow({}),
    ];
    for (const row of inconsistent) {
      const mapped = mapAsset(row);
      expect(mapped.aiExcluded).toBe(true);
      expect(mapped.spaceScope).toBeUndefined();
      expect(serverRetrievalCheck(mapped, [space({})], [])).toEqual({
        allowed: false,
        reason: 'confidential_excluded',
      });
    }
  });

  it('answers a budget topic from metadata only for an unseeded server sheet', () => {
    const seeded = mapAsset(
      assetRow({ id: '461c34b1-cc61-5594-941f-bcff5bc1d770', kind: 'sheet', title: 'Q4 Marketing Budget' })
    );
    expect(budgetTopicAnswer(seeded, 'Owner', '')).toContain('$24,500');
    const serverOnly = mapAsset(
      assetRow({ id: 'server-budget-sheet', kind: 'sheet', title: '2027 Budget Draft', space: null, spaceScope: 'my_drive' })
    );
    const answer = budgetTopicAnswer(serverOnly, 'Alex Morgan', '');
    expect(answer).toContain('2027 Budget Draft');
    expect(answer).toContain('Alex Morgan');
    expect(answer).not.toContain('$24,500');
    expect(answer).not.toContain('=(B7-C7)/B7');
  });

  it('never puts a hidden-Space row in My Drive', () => {
    const hidden = mapAsset(
      assetRow({ id: 'server-only-file', title: 'Grant notes', space: null, spaceScope: 'hidden_space' })
    );
    expect(hidden.driveSection).toBe('shared-drives');
    const mine = mapAsset(
      assetRow({ id: 'server-only-file', title: 'Personal notes', space: null, spaceScope: 'my_drive' })
    );
    expect(mine.driveSection).toBe('my-drive');
  });

  it('fails closed when the Space shape does not match the scope strictly', () => {
    const withoutSpace = (patch: Partial<AssetResponse>) => {
      const row = { ...assetRow(patch) } as Partial<AssetResponse>;
      delete row.space;
      return row as AssetResponse;
    };
    for (const row of [
      withoutSpace({ spaceScope: 'my_drive', space: null }),
      withoutSpace({ spaceScope: 'hidden_space', space: null }),
      assetRow({ spaceScope: 'visible_space', space: {} as AssetResponse['space'] }),
      assetRow({ spaceScope: 'visible_space', space: { id: 'space-1', name: '' } }),
      assetRow({ spaceScope: 'visible_space', space: { id: 'space-1', name: '   ' } }),
    ]) {
      const mapped = mapAsset(row);
      expect(mapped.spaceScope).toBeUndefined();
      expect(mapped.aiExcluded).toBe(true);
      expect(serverRetrievalCheck(mapped, [space({})], [])).toEqual({
        allowed: false,
        reason: 'confidential_excluded',
      });
    }
  });

  it('prefers the server row owner displayName over a conflicting directory name', () => {
    const withServerName = mapAsset(
      assetRow({ owner: { id: 'u-owner', displayName: 'Server Owner' } })
    );
    expect(resolveAssetOwnerName(withServerName, () => 'Stale Directory Name')).toBe(
      'Server Owner'
    );
    const withBlankName = mapAsset(
      assetRow({ owner: { id: 'u-owner', displayName: '   ' } })
    );
    expect(resolveAssetOwnerName(withBlankName, () => 'Directory Owner')).toBe('Directory Owner');
    expect(resolveAssetOwnerName(withBlankName, () => undefined)).toBe('u-owner');
  });

  it('quotes slide KPI charts only for a seeded deck', () => {
    const seeded = mapAsset(
      assetRow({ id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c', kind: 'slide', title: 'Seeded deck' })
    );
    expect(mentionedAssetDetail(seeded, 0)).toContain('live KPI charts');
    const serverOnly = mapAsset(
      assetRow({ id: 'server-only-deck', kind: 'slide', title: 'Server deck', space: null, spaceScope: 'my_drive' })
    );
    expect(mentionedAssetDetail(serverOnly, 0)).toBe('');
  });

  it('denies a file in an AI-excluded folder', () => {
    const asset = mapAsset(
      assetRow({
        id: '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c',
        title: 'Team Onboarding Guide',
        space: { id: 'space-1', name: 'Legal & Contracts' },
      })
    );
    expect(
      serverRetrievalCheck(asset, [space({ name: 'Legal & Contracts' })], excluded)
    ).toEqual({ allowed: false, reason: 'folder_excluded' });
  });
});
