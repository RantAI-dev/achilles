import { describe, expect, it } from 'bun:test';
import type { AppMode, ModuleId } from '../../types/achilles';
import { buildAppRoute, parseAppRoute, type DocsRouteTab } from '../routing';

const HOME = { appMode: 'prototype', activeModule: 'home', docsTab: 'requirements' };

describe('parseAppRoute', () => {
  it('maps the root path to the prototype home', () => {
    expect(parseAppRoute('/')).toEqual(HOME);
    expect(parseAppRoute('')).toEqual(HOME);
  });

  it('maps each workspace module path to its module', () => {
    expect(parseAppRoute('/calendar')).toEqual({
      appMode: 'prototype',
      activeModule: 'calendar',
      docsTab: 'requirements',
    });
    expect(parseAppRoute('/workspace')).toEqual({
      appMode: 'prototype',
      activeModule: 'workspace',
      docsTab: 'requirements',
    });
    expect(parseAppRoute('/admin')).toEqual({
      appMode: 'prototype',
      activeModule: 'admin',
      docsTab: 'requirements',
    });
  });

  it('recognises every module id', () => {
    const modules: ModuleId[] = [
      'home',
      'agents',
      'chat',
      'mail',
      'calendar',
      'meetings',
      'workspace',
      'tasks',
      'approvals',
      'contacts',
      'admin',
    ];
    for (const id of modules) {
      expect(parseAppRoute(`/${id}`).activeModule).toBe(id);
    }
  });

  it('maps /docs to the requirements tab by default', () => {
    expect(parseAppRoute('/docs')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'requirements',
    });
  });

  it('maps /docs/requirements to the requirements tab', () => {
    expect(parseAppRoute('/docs/requirements')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'requirements',
    });
  });

  it('maps /docs/architecture to the architecture tab', () => {
    expect(parseAppRoute('/docs/architecture')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'architecture',
    });
  });

  it('ignores trailing slashes', () => {
    expect(parseAppRoute('/calendar/')).toEqual(parseAppRoute('/calendar'));
    expect(parseAppRoute('/docs/architecture/')).toEqual(parseAppRoute('/docs/architecture'));
    expect(parseAppRoute('///')).toEqual(HOME);
  });

  it('is case-insensitive', () => {
    expect(parseAppRoute('/Calendar')).toEqual(parseAppRoute('/calendar'));
    expect(parseAppRoute('/CALENDAR/')).toEqual(parseAppRoute('/calendar'));
    expect(parseAppRoute('/DOCS/ARCHITECTURE')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'architecture',
    });
  });

  it('falls back to the prototype home for an unknown path', () => {
    expect(parseAppRoute('/unknown')).toEqual(HOME);
    expect(parseAppRoute('/calendarx')).toEqual(HOME);
    expect(parseAppRoute('/settings/profile')).toEqual(HOME);
  });

  it('falls back to the requirements tab for an unknown docs tab', () => {
    expect(parseAppRoute('/docs/unknown')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'requirements',
    });
  });
});

describe('buildAppRoute', () => {
  it('builds the root path for the prototype home', () => {
    expect(buildAppRoute('prototype', 'home', 'requirements')).toBe('/');
  });

  it('builds a module path for a prototype module', () => {
    expect(buildAppRoute('prototype', 'calendar', 'requirements')).toBe('/calendar');
    expect(buildAppRoute('prototype', 'workspace', 'requirements')).toBe('/workspace');
    expect(buildAppRoute('prototype', 'admin', 'requirements')).toBe('/admin');
  });

  it('builds a docs path for each docs tab', () => {
    expect(buildAppRoute('docs', 'home', 'requirements')).toBe('/docs/requirements');
    expect(buildAppRoute('docs', 'home', 'architecture')).toBe('/docs/architecture');
  });

  it('ignores the active module while in docs mode', () => {
    expect(buildAppRoute('docs', 'calendar', 'architecture')).toBe('/docs/architecture');
  });

  it('round-trips through parseAppRoute', () => {
    const cases: Array<[AppMode, ModuleId, DocsRouteTab]> = [
      ['prototype', 'home', 'requirements'],
      ['prototype', 'calendar', 'requirements'],
      ['prototype', 'workspace', 'requirements'],
      ['prototype', 'admin', 'requirements'],
      ['docs', 'home', 'requirements'],
      ['docs', 'home', 'architecture'],
    ];
    for (const [appMode, activeModule, docsTab] of cases) {
      const path = buildAppRoute(appMode, activeModule, docsTab);
      expect(parseAppRoute(path)).toEqual({ appMode, activeModule, docsTab });
    }
  });
});
