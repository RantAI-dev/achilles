import { describe, expect, it } from 'bun:test';
import type { AppMode, ModuleId } from '../../types/achilles';
import { buildAppRoute, parseAppRoute, type DocsRouteTab } from '../routing';

const HOME = { appMode: 'prototype', activeModule: 'home', docsTab: 'requirements', chatConversationId: null, shareLinkToken: null };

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
      chatConversationId: null,
      shareLinkToken: null,
    });
    expect(parseAppRoute('/workspace')).toEqual({
      appMode: 'prototype',
      activeModule: 'workspace',
      docsTab: 'requirements',
      chatConversationId: null,
      shareLinkToken: null,
    });
    expect(parseAppRoute('/admin')).toEqual({
      appMode: 'prototype',
      activeModule: 'admin',
      docsTab: 'requirements',
      chatConversationId: null,
      shareLinkToken: null,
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
      chatConversationId: null,
      shareLinkToken: null,
    });
  });

  it('maps /docs/requirements to the requirements tab', () => {
    expect(parseAppRoute('/docs/requirements')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'requirements',
      chatConversationId: null,
      shareLinkToken: null,
    });
  });

  it('maps /docs/architecture to the architecture tab', () => {
    expect(parseAppRoute('/docs/architecture')).toEqual({
      appMode: 'docs',
      activeModule: 'home',
      docsTab: 'architecture',
      chatConversationId: null,
      shareLinkToken: null,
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
      chatConversationId: null,
      shareLinkToken: null,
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
      chatConversationId: null,
      shareLinkToken: null,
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
      expect(parseAppRoute(path)).toEqual({ appMode, activeModule, docsTab, chatConversationId: null, shareLinkToken: null });
    }
  });
});

describe('chat room in the path (W2-22)', () => {
  it('parses /chat/<id> to the room id and keeps the id case', () => {
    expect(parseAppRoute('/chat/0193b2c4-AbC')).toEqual({
      appMode: 'prototype',
      activeModule: 'chat',
      docsTab: 'requirements',
      chatConversationId: '0193b2c4-AbC',
      shareLinkToken: null,
    });
  });

  it('lowercases the module segment but keeps the id as written', () => {
    expect(parseAppRoute('/CHAT/Room-ID').chatConversationId).toBe('Room-ID');
    expect(parseAppRoute('/CHAT/Room-ID').activeModule).toBe('chat');
  });

  it('decodes a percent-encoded id', () => {
    expect(parseAppRoute('/chat/a%2Fb%20c').chatConversationId).toBe('a/b c');
  });

  it('treats a malformed escape as no room', () => {
    expect(parseAppRoute('/chat/%E0%A4%A').chatConversationId).toBeNull();
    expect(parseAppRoute('/chat/%E0%A4%A').activeModule).toBe('chat');
  });

  it('gives the bare list for /chat and for /chat with a trailing slash', () => {
    expect(parseAppRoute('/chat').chatConversationId).toBeNull();
    expect(parseAppRoute('/chat/').chatConversationId).toBeNull();
    expect(parseAppRoute('/chat/').activeModule).toBe('chat');
    expect(parseAppRoute('/chat/abc/').chatConversationId).toBe('abc');
  });

  it('ignores extra segments after the id', () => {
    expect(parseAppRoute('/chat/abc/def/ghi').chatConversationId).toBe('abc');
    expect(parseAppRoute('/chat/abc/def').activeModule).toBe('chat');
  });

  it('leaves the other modules unchanged, even with a second segment', () => {
    expect(parseAppRoute('/mail/abc')).toEqual({
      appMode: 'prototype',
      activeModule: 'mail',
      docsTab: 'requirements',
      chatConversationId: null,
      shareLinkToken: null,
    });
    expect(parseAppRoute('/calendar/2026-12-05').activeModule).toBe('calendar');
    expect(parseAppRoute('/calendar/2026-12-05').chatConversationId).toBeNull();
  });

  it('round-trips a room id through buildAppRoute and parseAppRoute', () => {
    for (const id of ['abc', '0193b2c4-0000-7000-8000-00000000a001', 'a/b c', 'Mixed-Case']) {
      const path = buildAppRoute('prototype', 'chat', 'requirements', id);
      expect(path).toBe(`/chat/${encodeURIComponent(id)}`);
      expect(parseAppRoute(path).chatConversationId).toBe(id);
    }
  });

  it('builds /chat without an id and ignores the id for other modules', () => {
    expect(buildAppRoute('prototype', 'chat', 'requirements')).toBe('/chat');
    expect(buildAppRoute('prototype', 'chat', 'requirements', null)).toBe('/chat');
    expect(buildAppRoute('prototype', 'mail', 'requirements', 'abc')).toBe('/mail');
    expect(buildAppRoute('docs', 'chat', 'architecture', 'abc')).toBe('/docs/architecture');
  });
});

describe('share link in the path', () => {
  it('parses /share/<token> to the workspace and keeps the token as written', () => {
    expect(parseAppRoute('/share/AbC_dEf-123')).toEqual({
      appMode: 'prototype',
      activeModule: 'workspace',
      docsTab: 'requirements',
      chatConversationId: null,
      shareLinkToken: 'AbC_dEf-123',
    });
  });

  it('is case-insensitive in the prefix, allows one trailing slash, and refuses other shapes', () => {
    expect(parseAppRoute('/SHARE/AbC/').shareLinkToken).toBe('AbC');
    expect(parseAppRoute('/share')).toEqual(HOME);
    expect(parseAppRoute('/share/')).toEqual(HOME);
    expect(parseAppRoute('/share/a/b')).toEqual(HOME);
    expect(parseAppRoute('/share/a//')).toEqual(HOME);
    expect(parseAppRoute('/shares/a')).toEqual(HOME);
  });

  it('leaves every other route without a share token', () => {
    expect(parseAppRoute('/workspace').shareLinkToken).toBeNull();
    expect(parseAppRoute('/chat/abc').shareLinkToken).toBeNull();
    expect(parseAppRoute('/').shareLinkToken).toBeNull();
  });
});
