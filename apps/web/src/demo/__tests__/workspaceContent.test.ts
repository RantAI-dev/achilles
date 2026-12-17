import { describe, expect, test } from 'bun:test';

import { demoRuntime } from '../../api/demoRuntime';
import { SEED_ASSETS } from '../../data/seedData';
import contentFixture from '../fixtures/workspace-content.json';
import workspace from '../fixtures/workspace.json';

const content = contentFixture as Record<string, Record<string, unknown>>;
const assetIds = new Set(workspace.assets.map((a) => a.id));
const TEMPLATE_KINDS = new Set(['budget', 'roadmap', 'feedback']);
const CONTENT_FIELDS = [
  'folder',
  'description',
  'aiExcluded',
  'sheetCells',
  'templateKind',
  'backingBaseId',
  'embeddedBaseId',
  'projectIds',
] as const;

describe('workspace content fixture', () => {
  test('every entry is keyed by an asset in workspace.json', () => {
    for (const id of Object.keys(content)) {
      expect(assetIds.has(id), id).toBe(true);
    }
  });

  test('every seed row with prototype content has an entry under its id', () => {
    for (const seedAsset of SEED_ASSETS) {
      const record = seedAsset as unknown as Record<string, unknown>;
      const hasContent = CONTENT_FIELDS.some((field) => record[field] !== undefined);
      if (!hasContent) continue;
      expect(Object.hasOwn(content, seedAsset.id), seedAsset.title).toBe(true);
    }
  });

  test('entries carry only prototype content fields, with the values the seed has', () => {
    for (const [id, entry] of Object.entries(content)) {
      for (const field of Object.keys(entry)) {
        expect((CONTENT_FIELDS as readonly string[]).includes(field), `${id}.${field}`).toBe(true);
      }
      const seedAsset = SEED_ASSETS.find((a) => a.id === id);
      expect(seedAsset, id).toBeDefined();
      expect(entry.description, id).toBe(seedAsset!.description);
      expect(entry.folder, id).toBe(seedAsset!.folder);
    }
  });

  test('template kinds are the ones the editors know', () => {
    for (const [id, entry] of Object.entries(content)) {
      if ('templateKind' in entry) {
        expect(TEMPLATE_KINDS.has(entry.templateKind as string), id).toBe(true);
      }
    }
  });

  test('the demo runtime hands out the same content', () => {
    expect(demoRuntime).not.toBeNull();
    expect(demoRuntime!.workspaceContent).toEqual(content);
  });
});
