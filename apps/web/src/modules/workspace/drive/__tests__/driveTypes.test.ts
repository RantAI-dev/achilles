// The Trash rules as the server judges them: owner, or a manager of the asset's Space
// (`canManage`, which the server derives to include org admins on company and team Spaces).
// A direct editor grant reads `editor` like a Space editor does, but it is neither.
import { describe, expect, it } from 'bun:test';
import type { SpaceResponse } from '../../../../api/clients/workspace';
import { mayRestoreAsset, mayToggleAssetAiExclusion, mayTrashAsset } from '../driveTypes';

const SPACE_ID = 'space-1';

function spaces(canManage: boolean): ReadonlyMap<string, SpaceResponse> {
  return new Map([
    [SPACE_ID, { id: SPACE_ID, access: { canManage } } as unknown as SpaceResponse],
  ]);
}

interface RuleAsset {
  trashedAt: string | null;
  space: { id: string } | null;
  access: { role: string };
}

const inSpace = (role: string, trashedAt: string | null = null): RuleAsset => ({
  trashedAt,
  space: { id: SPACE_ID },
  access: { role },
});

const inMyDrive = (role: string, trashedAt: string | null = null): RuleAsset => ({
  trashedAt,
  space: null,
  access: { role },
});

describe('mayTrashAsset', () => {
  it('the owner may trash a live asset, and no longer once it is trashed', () => {
    expect(mayTrashAsset(inMyDrive('owner'), spaces(false))).toBe(true);
    expect(mayTrashAsset(inMyDrive('owner', '2026-01-02T00:00:00.000Z'), spaces(false))).toBe(false);
    expect(mayTrashAsset(inSpace('owner'), spaces(false))).toBe(true);
  });

  it('a Space manager may trash, including an org admin the server derives as one (canManage)', () => {
    expect(mayTrashAsset(inSpace('editor'), spaces(true))).toBe(true);
    expect(mayTrashAsset(inSpace('editor'), spaces(false))).toBe(false);
  });

  it('a viewer may not trash', () => {
    expect(mayTrashAsset(inSpace('viewer'), spaces(false))).toBe(false);
    expect(mayTrashAsset(inMyDrive('viewer'), spaces(false))).toBe(false);
  });

  it('a direct editor grant may not trash, in My Drive or in a Space', () => {
    // The grant reads `editor`, exactly like a Space editor: role alone would wrongly offer it.
    expect(mayTrashAsset(inMyDrive('editor'), spaces(false))).toBe(false);
    expect(mayTrashAsset(inSpace('editor'), spaces(false))).toBe(false);
  });

  it('a guest who does not own the asset may not trash it', () => {
    expect(mayTrashAsset(inMyDrive('viewer'), spaces(false))).toBe(false);
    expect(mayTrashAsset(inSpace('viewer'), spaces(false))).toBe(false);
  });

  it('an asset in a Space the caller cannot manage (or cannot see) may not be trashed by a non-owner', () => {
    expect(mayTrashAsset(inSpace('editor'), new Map())).toBe(false);
  });
});

describe('mayRestoreAsset', () => {
  const TRASHED = '2026-01-02T00:00:00.000Z';

  it('the owner may restore a trashed asset, and may not "restore" a live one', () => {
    expect(mayRestoreAsset(inMyDrive('owner', TRASHED), spaces(false))).toBe(true);
    expect(mayRestoreAsset(inMyDrive('owner'), spaces(false))).toBe(false);
  });

  it('a Space manager may restore, a Space editor who is not a manager may not', () => {
    expect(mayRestoreAsset(inSpace('editor', TRASHED), spaces(true))).toBe(true);
    expect(mayRestoreAsset(inSpace('editor', TRASHED), spaces(false))).toBe(false);
  });

  it('a direct editor grant may not restore, in My Drive or in a Space', () => {
    expect(mayRestoreAsset(inMyDrive('editor', TRASHED), spaces(false))).toBe(false);
    expect(mayRestoreAsset(inSpace('editor', TRASHED), spaces(false))).toBe(false);
  });

  it('a viewer or guest who does not own the asset may not restore it', () => {
    expect(mayRestoreAsset(inSpace('viewer', TRASHED), spaces(false))).toBe(false);
    expect(mayRestoreAsset(inMyDrive('viewer', TRASHED), spaces(false))).toBe(false);
  });
});

// The AI-exclusion PATCH rule as the server judges it: an active org owner or admin on a
// live asset. Space roles never enter it, so a Space manager who is only a member may not.
describe('mayToggleAssetAiExclusion', () => {
  const live = { trashedAt: null };
  const trashed = { trashedAt: '2026-01-02T00:00:00.000Z' };

  it('owner and admin may toggle a live asset', () => {
    expect(mayToggleAssetAiExclusion('owner', live)).toBe(true);
    expect(mayToggleAssetAiExclusion('admin', live)).toBe(true);
  });

  it('member and guest may not', () => {
    expect(mayToggleAssetAiExclusion('member', live)).toBe(false);
    expect(mayToggleAssetAiExclusion('guest', live)).toBe(false);
  });

  it('nobody may toggle a trashed asset', () => {
    expect(mayToggleAssetAiExclusion('owner', trashed)).toBe(false);
    expect(mayToggleAssetAiExclusion('admin', trashed)).toBe(false);
  });
});
