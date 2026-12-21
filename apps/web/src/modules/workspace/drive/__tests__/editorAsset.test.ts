import { describe, expect, test } from 'bun:test';
import type { AssetResponse } from '../../../../api/clients/workspace';
import type { WorkspaceAssetContent } from '../../../../types/workspaceAssetContent';
import { assetRights, effectiveRights, toEditorAsset } from '../editorAsset';

const OWNER_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const SPACE_ID = '00637132-63b1-519f-89a2-5521e22275b6';

function serverAsset(overrides: Partial<AssetResponse> = {}, role = 'editor', canShare = false): AssetResponse {
  return {
    id: '5006adc9-ab6f-58c6-9997-b44aacfa4ef0',
    kind: 'doc',
    title: 'Q4 Product Launch Plan',
    owner: { id: OWNER_ID, displayName: 'Alex' },
    space: { id: SPACE_ID, name: 'Engineering' },
    aiExcluded: false,
    spaceScope: 'visible_space',
    isStarred: true,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-16T09:30:00.000Z',
    access: { role, canRename: false, canMove: false, canShare, canDuplicate: true },
    ...overrides,
  };
}

const CONTENT: WorkspaceAssetContent = {
  folder: 'Product',
  description: 'Launch checklist.',
  embeddedBaseId: 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d',
  projectIds: ['cd2950df-214e-5dc4-9888-99cb2f27d926'],
};

describe('assetRights', () => {
  test('an owner may edit, comment and share', () => {
    expect(assetRights({ role: 'owner', canRename: true, canMove: true, canShare: true, canDuplicate: true })).toEqual({
      canEdit: true,
      canComment: true,
      canShare: true,
      canMove: true,
    });
  });

  test('an editor may edit and comment, and shares only when the server says so', () => {
    expect(assetRights({ role: 'editor', canRename: true, canMove: true, canShare: false, canDuplicate: true })).toEqual({
      canEdit: true,
      canComment: true,
      canShare: false,
      canMove: true,
    });
  });

  test('a commenter may comment but not edit', () => {
    expect(assetRights({ role: 'commenter', canRename: false, canMove: false, canShare: false, canDuplicate: false })).toEqual({
      canEdit: false,
      canComment: true,
      canShare: false,
      canMove: false,
    });
  });

  test('a viewer may neither edit nor comment, even when the server allows sharing', () => {
    expect(assetRights({ role: 'viewer', canRename: false, canMove: false, canShare: true, canDuplicate: true })).toEqual({
      canEdit: false,
      canComment: false,
      canShare: true,
      canMove: false,
    });
  });
});

describe('effectiveRights', () => {
  test('a trashed file takes nothing from a higher link role, and is never shared', () => {
    const normal = serverAsset({
      trashedAt: '2026-11-11T08:30:00.000Z',
      access: { role: 'viewer', canRename: false, canMove: true, canShare: true, canDuplicate: false },
    });
    expect(effectiveRights(normal, { asset: normal, linkRole: 'editor' })).toEqual({
      canEdit: false,
      canComment: false,
      canShare: false,
      canMove: true,
    });
  });
});

describe('toEditorAsset', () => {
  test('maps the server fields and takes the prototype content from the entry', () => {
    const opened = toEditorAsset(serverAsset(), CONTENT);
    expect(opened).not.toBeNull();
    const { asset } = opened!;
    expect(asset.id).toBe('5006adc9-ab6f-58c6-9997-b44aacfa4ef0');
    expect(asset.title).toBe('Q4 Product Launch Plan');
    expect(asset.type).toBe('doc');
    expect(asset.ownerId).toBe(OWNER_ID);
    expect(asset.spaceId).toBe(SPACE_ID);
    expect(asset.updatedAt).toBe('2026-12-16T09:30:00.000Z');
    expect(asset.starred).toBe(true);
    expect(asset.folder).toBe('Product');
    expect(asset.description).toBe('Launch checklist.');
    expect(asset.embeddedBaseId).toBe('b62e0f49-9497-5dc1-b67e-ab41b5e8633d');
    expect(asset.projectIds).toEqual(['cd2950df-214e-5dc4-9888-99cb2f27d926']);
  });

  test('a null Space leaves spaceId unset, so the file sits in My Drive', () => {
    const { asset } = toEditorAsset(serverAsset({ space: null, kind: 'form' }), {})!;
    expect(asset.spaceId).toBeUndefined();
    expect(asset.type).toBe('form');
  });

  test('missing content gives neutral defaults', () => {
    const { asset, rights } = toEditorAsset(serverAsset({ space: null }), undefined)!;
    expect(asset.folder).toBe('');
    expect(asset.description).toBe('');
    expect(asset.driveSection).toBe('my-drive');
    expect(asset.linkAccess).toBe('private');
    expect(asset.guests).toEqual([]);
    expect(asset.disableDownload).toBe(false);
    expect(asset.backingBaseId).toBeUndefined();
    expect(asset.embeddedBaseId).toBeUndefined();
    expect(asset.sheetCells).toBeUndefined();
    expect(asset.aiExcluded).toBe(false);
    expect(rights.canEdit).toBe(true);
  });

  test('the server per-file AI flag reaches the editor asset without content', () => {
    const { asset } = toEditorAsset(serverAsset({ aiExcluded: true }), undefined)!;
    expect(asset.aiExcluded).toBe(true);
    const fromContent = toEditorAsset(serverAsset(), { aiExcluded: true })!;
    expect(fromContent.asset.aiExcluded).toBe(true);
  });

  test('carries the rights of the viewer\'s role with the asset', () => {
    expect(toEditorAsset(serverAsset({}, 'viewer'), CONTENT)!.rights).toEqual({
      canEdit: false,
      canComment: false,
      canShare: false,
      canMove: false,
    });
  });

  test('each editor kind maps to its type', () => {
    for (const kind of ['doc', 'sheet', 'slide', 'form', 'base']) {
      expect(toEditorAsset(serverAsset({ kind }), {})!.asset.type).toBe(kind as 'doc');
    }
  });

  test('a kind without an editor is not opened', () => {
    expect(toEditorAsset(serverAsset({ kind: 'file' }), {})).toBeNull();
  });
});
