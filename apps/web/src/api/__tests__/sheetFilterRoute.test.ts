// A client writes the filter of a sheet only where the server announces `sheets.filter`: an older
// server refuses the key.
import { describe, expect, test } from 'bun:test';
import { routeFeature } from '../access';
import { MIGRATED_MODULES } from '../migratedModules';

const route = (mode: 'api' | 'demo', capabilities: string[]) =>
  routeFeature('sheets.filter', { mode, hybrid: false, capabilities, migrated: MIGRATED_MODULES });

describe('sheets.filter', () => {
  test('follows the capability of the server', () => {
    expect(route('api', ['sheets.filter'])).toBe('api');
    expect(route('api', [])).toBe('hidden');
    expect(route('demo', [])).toBe('demo');
  });
});
