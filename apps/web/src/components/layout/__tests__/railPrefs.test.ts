import { describe, expect, it } from 'bun:test';
import { arrangeRail, keepUnlisted, mergeShownOrder, resetRail } from '../railPrefs';
import { arrangePhoneBar } from '../phone/phoneBarPrefs';
import type { BarItem } from '../railPrefs';
import type { ModuleId } from '../../../types/achilles';

const AVAILABLE: ModuleId[] = ['home', 'agents', 'chat', 'mail', 'tasks', 'admin'];

describe('arrangeRail', () => {
  it('keeps Home and Admin out of the user apps and shows everything by default', () => {
    const { order, hidden } = arrangeRail(AVAILABLE, null);
    expect(order).toEqual(['agents', 'chat', 'mail', 'tasks']);
    expect(hidden.size).toBe(0);
  });

  it('applies a saved order, drops apps the user lost and appends new ones shown', () => {
    const { order, hidden } = arrangeRail(AVAILABLE, {
      order: ['tasks', 'meetings', 'chat', 'home'],
      hidden: ['chat', 'meetings'],
    });
    expect(order).toEqual(['tasks', 'chat', 'agents', 'mail']);
    expect([...hidden]).toEqual(['chat']);
  });
});

describe('mergeShownOrder', () => {
  it('reorders the shown apps and leaves hidden apps in their slots', () => {
    const order: ModuleId[] = ['agents', 'chat', 'mail', 'tasks'];
    expect(mergeShownOrder(order, new Set<ModuleId>(['chat']), ['tasks', 'agents', 'mail'])).toEqual([
      'tasks',
      'chat',
      'agents',
      'mail',
    ]);
  });
});

describe('arrangePhoneBar', () => {
  it('starts as today: Home, three apps and Search on a bar of five, Admin last', () => {
    const bar = arrangePhoneBar(AVAILABLE, true, null);
    expect(bar.order).toEqual(['home', 'agents', 'chat', 'mail', 'search', 'tasks', 'admin']);
    expect(bar.barSize).toBe(5);
  });

  it('keeps where the user moved Home and Search, and which of them are hidden', () => {
    const bar = arrangePhoneBar(AVAILABLE, true, {
      order: ['chat', 'search', 'mail', 'home', 'agents', 'tasks'],
      hidden: ['home'],
      barSize: 3,
    });
    expect(bar.order).toEqual(['chat', 'search', 'mail', 'home', 'agents', 'tasks', 'admin']);
    expect([...bar.hidden]).toEqual(['home']);
    expect(bar.barSize).toBe(3);
  });

  it('drops Search without the search capability and ignores a bar size it does not offer', () => {
    const bar = arrangePhoneBar(AVAILABLE, false, { order: [], hidden: [], barSize: 9 });
    expect(bar.order).not.toContain('search');
    expect(bar.barSize).toBe(5);
  });
});

describe('arrangePhoneBar with apps hidden or lost', () => {
  it('counts the default place of Search among the shown entries', () => {
    const bar = arrangePhoneBar([...AVAILABLE, 'calendar'], true, { order: ['agents', 'chat', 'mail', 'tasks', 'calendar'], hidden: ['agents'] });
    const shown = bar.order.filter((id) => !bar.hidden.has(id));
    expect(shown).toEqual(['home', 'chat', 'mail', 'tasks', 'search', 'calendar', 'admin']);
  });

  it('is never empty: Home comes back, else the first app', () => {
    const everything = { order: [], hidden: ['home', 'search', 'admin', 'agents', 'chat', 'mail', 'tasks'] as BarItem[] };
    expect(arrangePhoneBar(AVAILABLE, true, everything).hidden.has('home')).toBe(false);
    const lost = arrangePhoneBar(['chat', 'mail'], true, everything);
    expect(lost.order.filter((id) => !lost.hidden.has(id))).toEqual(['chat']);
  });
});

describe('resetRail', () => {
  it('restores the app order and hidden apps, and keeps the choices of the phone', () => {
    const prev = { order: ['search', 'tasks', 'chat', 'home', 'agents', 'mail'] as BarItem[], hidden: ['home', 'chat'] as BarItem[], barSize: 3 };
    const apps: ModuleId[] = ['agents', 'chat', 'mail', 'tasks'];
    expect(resetRail(prev, apps)).toEqual({ order: ['search', 'agents', 'chat', 'home', 'mail', 'tasks'], hidden: ['home'], barSize: 3 });
    expect(resetRail({ order: ['tasks', 'agents'], hidden: ['chat'] }, apps)).toBeNull();
  });
});

describe('keepUnlisted', () => {
  it('a desktop reorder keeps the phone places of Home and Search, their hidden state and the bar size', () => {
    const prev = { order: ['home', 'agents', 'search', 'chat'] as const, hidden: ['search', 'chat'] as const, barSize: 4 };
    const next = keepUnlisted({ ...prev, order: [...prev.order], hidden: [...prev.hidden] }, ['chat', 'agents'], new Set<ModuleId>());
    expect(next).toEqual({ order: ['home', 'chat', 'search', 'agents'], hidden: ['search'], barSize: 4 });
  });

  it('keeps apps the user cannot open right now', () => {
    const next = keepUnlisted({ order: ['meetings', 'chat', 'mail'], hidden: ['meetings'] }, ['mail', 'chat'], new Set(['chat']));
    expect(next).toEqual({ order: ['meetings', 'mail', 'chat'], hidden: ['chat', 'meetings'] });
  });
});
