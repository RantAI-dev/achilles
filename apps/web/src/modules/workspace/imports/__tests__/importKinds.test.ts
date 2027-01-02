// The list of import kinds, the checks made before an upload, and the words for a failure.
import { describe, expect, it } from 'bun:test';
import { routeFeature } from '../../../../api/access';
import { UNKNOWN_UPLOAD_LIMITS } from '../../../../api/uploadLimits';
import { MIGRATED_MODULES } from '../../../../api/migratedModules';
import { importErrorText } from '../importErrors';
import { checkImportFile } from '../importFile';
import { CSV_IMPORT_KIND, OFFICE_IMPORT_KINDS, WORD_IMPORT_KIND } from '../importKinds';

const MIB = 1024 * 1024;

const WORD_KEYS = [
  'comments', 'trackedChanges', 'headersFooters', 'pageLayout', 'footnotes', 'textBoxes',
  'tableOfContents', 'equations', 'drawings', 'charts', 'embeddedObjects', 'macros', 'images',
  'externalImages', 'links', 'internalLinks', 'textColors', 'fonts', 'alignment', 'superSubscript',
  'hiddenText', 'symbols', 'numbering', 'listLevels', 'tables',
];

describe('office import kinds', () => {
  // One `office.import` capability covers every format, so a listed kind is offered even while the
  // server answers 400 for its format. A kind joins the list with its importer.
  it('ships no entry at all: an import becomes a kind that can no longer be created', () => {
    expect(OFFICE_IMPORT_KINDS).toEqual([]);
  });

  it('takes .csv up to 10 MiB, for the new sheet screen only', () => {
    expect(CSV_IMPORT_KIND.menuLabel).toBe('Import a CSV file');
    expect(CSV_IMPORT_KIND.files).toEqual([{ ending: '.csv', format: 'csv', maxBytes: 10 * MIB }]);
    expect(CSV_IMPORT_KIND.leftOut).toEqual({});
    expect(CSV_IMPORT_KIND.opensIn).toBe('sheet-editor');
  });

  it('keeps Word ready: .docx up to 25 MiB', () => {
    expect(WORD_IMPORT_KIND.id).toBe('word');
    expect(WORD_IMPORT_KIND.menuLabel).toBe('Import a Word document');
    expect(WORD_IMPORT_KIND.files).toEqual([{ ending: '.docx', format: 'docx', maxBytes: 25 * MIB }]);
  });

  it('has words for every Word key', () => {
    const words = WORD_IMPORT_KIND.leftOut;
    expect(Object.keys(words).sort()).toEqual([...WORD_KEYS].sort());
    for (const key of WORD_KEYS) expect(words[key].length).toBeGreaterThan(3);
  });

  it('says of what was changed how it was changed, never that it was dropped', () => {
    const words = WORD_IMPORT_KIND.leftOut;
    expect(words.trackedChanges).toMatch(/accepted/i);
    expect(words.footnotes).toMatch(/moved to the end/i);
    expect(words.textBoxes).toMatch(/plain text/i);
    expect(words.equations).toMatch(/plain text/i);
    for (const key of ['numbering', 'listLevels', 'tables']) expect(words[key]).toMatch(/simplified/i);
  });

  it('refuses an empty file and one over the server limit', () => {
    const word = WORD_IMPORT_KIND;
    expect(checkImportFile(word, { name: 'a.docx', size: 0 }, UNKNOWN_UPLOAD_LIMITS).refusal).toBeTruthy();
    const small = { ...UNKNOWN_UPLOAD_LIMITS, maxBytes: MIB };
    expect(checkImportFile(word, { name: 'a.docx', size: 2 * MIB }, small).refusal).toBeTruthy();
  });

  it('has words for each error code a start or a job can carry', () => {
    const fallback = importErrorText('something_new');
    for (const code of [
      'invalid_request', 'permission_denied', 'not_found', 'conflict', 'workspace_storage_limit_reached',
      'payload_too_large', 'unsupported_media_type', 'unavailable', 'upstream_failed', 'rate_limited',
      'internal', 'timeout',
    ]) {
      expect(importErrorText(code)).not.toBe(fallback);
    }
  });
});

describe('office.import access', () => {
  // The demo builds no import routes, so the key is not a migrated module: a contract suite of that
  // name must not be run against the demo transport.
  it('routes to a server that names the capability, without a demo handler', () => {
    const api = { mode: 'api' as const, hybrid: false, migrated: MIGRATED_MODULES };
    expect(routeFeature('office.import', { ...api, capabilities: ['office.import'] })).toBe('api');
    expect(routeFeature('office.import', { ...api, capabilities: [] })).toBe('hidden');
    expect(MIGRATED_MODULES).not.toContain('office.import');
  });
});
