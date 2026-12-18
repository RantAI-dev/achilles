import { describe, expect, test } from 'bun:test';

import { demoRuntime } from '../../api/demoRuntime';
import contentFixture from '../fixtures/workspace-content.json';
import workspace from '../fixtures/workspace.json';

const content = contentFixture as Record<string, Record<string, unknown>>;
const assetIds = new Set(workspace.assets.map((a) => a.id));
const baseIds = new Set(workspace.assets.filter((a) => a.kind === 'base').map((a) => a.id));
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

  test('linked Bases are Bases in workspace.json', () => {
    for (const [id, entry] of Object.entries(content)) {
      if ('backingBaseId' in entry) {
        expect(baseIds.has(entry.backingBaseId as string), `${id}.backingBaseId`).toBe(true);
      }
      if ('embeddedBaseId' in entry) {
        expect(baseIds.has(entry.embeddedBaseId as string), `${id}.embeddedBaseId`).toBe(true);
      }
    }
  });

  test('entries carry only prototype content fields, each with a folder and description', () => {
    for (const [id, entry] of Object.entries(content)) {
      for (const field of Object.keys(entry)) {
        expect((CONTENT_FIELDS as readonly string[]).includes(field), `${id}.${field}`).toBe(true);
      }
      expect(typeof entry.folder, `${id}.folder`).toBe('string');
      expect(typeof entry.description, `${id}.description`).toBe('string');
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
