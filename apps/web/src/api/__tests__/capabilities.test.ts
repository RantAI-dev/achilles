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

// W3-2w acceptance: the server's `calendar.events` backs the Calendar module key; `calendar.settings`
// backs the Admin settings, holidays and rooms. Both route to the server only together with the web list.
describe('migrated Calendar on the server list', () => {
  const server = ['admin', 'chat', 'contacts', 'calendar.settings', 'calendar.events'];
  const ctx = (caps: string[], hybrid = false) => ({ mode: 'api' as const, hybrid, capabilities: expandCapabilities(caps), migrated: MIGRATED_MODULES });

  it('adds the calendar module key after the server list', () => {
    expect(expandCapabilities(['calendar.events'])).toEqual(['calendar.events', 'calendar']);
    expect(expandCapabilities(['calendar.settings'])).toEqual(['calendar.settings']);
  });

  it('lists the calendar module and its settings as migrated', () => {
    expect(MIGRATED_MODULES).toContain('calendar');
    expect(MIGRATED_MODULES).toContain('calendar.settings');
  });

  it('routes the calendar and its settings to the server when the server backs them', () => {
    for (const key of ['calendar', 'calendar.settings'] as const) expect(routeFeature(key, ctx(server))).toBe('api');
  });

  it('hides them, or keeps them on the demo in hybrid mode, when the server does not', () => {
    for (const key of ['calendar', 'calendar.settings'] as const) {
      expect(routeFeature(key, ctx(['admin']))).toBe('hidden');
      expect(routeFeature(key, ctx(['admin'], true))).toBe('demo');
    }
  });

  it('ignores keys that only look like object properties', () => {
    expect(expandCapabilities(['constructor', 'toString'])).toEqual(['constructor', 'toString']);
  });
});

// W3-3w acceptance: the server's `calendar.recurrence` backs the series controls, on the same door as
// the Calendar module, and the contract suite runs its recurrence cases against the demo too.
describe('migrated Calendar recurrence', () => {
  const server = ['admin', 'calendar.events', 'calendar.settings', 'calendar.recurrence'];
  const ctx = (caps: string[], hybrid = false) => ({ mode: 'api' as const, hybrid, capabilities: expandCapabilities(caps), migrated: MIGRATED_MODULES });

  it('lists calendar.recurrence as migrated and needs no expansion', () => {
    expect(MIGRATED_MODULES).toContain('calendar.recurrence');
    expect(expandCapabilities(['calendar.recurrence'])).toEqual(['calendar.recurrence']);
  });

  it('routes recurrence to the server with the calendar, and hides it when the server does not list it', () => {
    expect(routeFeature('calendar.recurrence', ctx(server))).toBe('api');
    expect(routeFeature('calendar', ctx(server))).toBe('api');
    expect(routeFeature('calendar.recurrence', ctx(['calendar.events']))).toBe('hidden');
    expect(routeFeature('calendar.recurrence', ctx(['calendar.events'], true))).toBe('demo');
  });
});
