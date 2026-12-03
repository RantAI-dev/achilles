// W1-8b acceptance: the server names whole modules in `capabilities`; the web expands `admin` into
// the Admin tabs the server backs, and nothing else.
import { describe, expect, it } from 'bun:test';
import { routeFeature } from '../access';
import { expandCapabilities } from '../capabilities';
import { MIGRATED_MODULES } from '../migratedModules';

describe('expandCapabilities', () => {
  it('adds the backed Admin tabs after the server list', () => {
    expect(expandCapabilities(['admin', 'contacts'])).toEqual(['admin', 'contacts', 'admin.users', 'admin.teams']);
  });

  it('leaves a list without admin alone', () => {
    expect(expandCapabilities(['contacts'])).toEqual(['contacts']);
    expect(expandCapabilities([])).toEqual([]);
  });

  it('never repeats a key the server already sent', () => {
    expect(expandCapabilities(['admin.teams', 'admin'])).toEqual(['admin.teams', 'admin', 'admin.users']);
  });

  it('never backs an unbacked Admin tab', () => {
    const caps = expandCapabilities(['admin', 'contacts']);
    for (const tab of ['dlp', 'sso', 'ai_gov', 'audit']) expect(caps).not.toContain(`admin.${tab}`);
  });
});

describe('migrated Admin and Contacts on the server list', () => {
  const ctx = () => ({ mode: 'api' as const, hybrid: false, capabilities: expandCapabilities(['admin', 'contacts']), migrated: MIGRATED_MODULES });

  it('routes Admin, its Users and Teams tabs, and Contacts to the server', () => {
    for (const key of ['admin', 'admin.users', 'admin.teams', 'contacts'] as const) expect(routeFeature(key, ctx())).toBe('api');
  });

  it('hides the unbacked Admin tabs and the departments directory', () => {
    for (const key of ['admin.dlp', 'admin.sso', 'admin.ai_gov', 'admin.audit', 'contacts.departments'] as const) {
      expect(routeFeature(key, ctx())).toBe('hidden');
    }
  });
});
