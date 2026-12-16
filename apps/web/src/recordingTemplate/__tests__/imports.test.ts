// Behaviour 17: the template page stands alone. Followed from its entry module, its imports reach no store,
// auth, demo or module code and no api code outside api/media, so Egress's headless Chrome loads it without
// the rest of the app. livekit-client is loaded only through the media loader.
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkImportGraph, forbiddenReason, importedSpecifiers, TEMPLATE_ENTRY } from './importGraph';

describe('recording template imports', () => {
  it('reaches no store, auth, demo or module code, and no api code outside api/media', () => {
    const report = checkImportGraph(TEMPLATE_ENTRY);
    expect(report.offenders).toEqual([]);
  });

  it('follows the imports into the media loader, so the rule covers the code behind the room', () => {
    const { files } = checkImportGraph(TEMPLATE_ENTRY);
    expect(files).toContain('recordingTemplate/main.tsx');
    expect(files).toContain('recordingTemplate/RecordingTemplate.tsx');
    expect(files).toContain('recordingTemplate/liveRoom.ts');
    expect(files).toContain('api/media/livekitSession.ts');
  });
});

describe('import scan', () => {
  const kept = readFileSync(resolve(import.meta.dir, 'fixtures', 'importScanKept.txt'), 'utf8');
  const dropped = readFileSync(resolve(import.meta.dir, 'fixtures', 'importScanDropped.txt'), 'utf8');

  it('keeps value imports, re-exports, side-effect and dynamic imports, and @/ paths', () => {
    expect(importedSpecifiers(kept).sort()).toEqual(['../d', './a', './c', './e.css', './f', '@/store/b'].sort());
  });

  it('drops type-only imports and re-exports, and imports inside comments', () => {
    expect(importedSpecifiers(dropped)).toEqual(['./u']);
  });

  it('flags store, auth, demo and modules, other api code, and anything outside src', () => {
    expect(forbiddenReason('store/x.ts')).toContain('src/store/');
    expect(forbiddenReason('auth/session.ts')).toContain('src/auth/');
    expect(forbiddenReason('demo/seed.ts')).toContain('src/demo/');
    expect(forbiddenReason('modules/chat/View.tsx')).toContain('src/modules/');
    expect(forbiddenReason('api/http.ts')).toContain('src/api/');
    expect(forbiddenReason('api/mediaHelpers.ts')).toContain('src/api/');
    expect(forbiddenReason('../vite.config.ts')).toContain('outside src/');
  });

  it('allows api/media, shared components and libraries', () => {
    expect(forbiddenReason('api/media/livekitSession.ts')).toBeNull();
    expect(forbiddenReason('components/ui/button.tsx')).toBeNull();
    expect(forbiddenReason('lib/format.ts')).toBeNull();
    expect(forbiddenReason('recordingTemplate/main.tsx')).toBeNull();
  });
});
