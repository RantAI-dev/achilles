import { describe, expect, it } from 'bun:test';
import { arrangeRail, keepUnlisted, mergeShownOrder, resetRail } from '../railPrefs';
import { arrangePhoneBar } from '../phone/phoneBarPrefs';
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
  it('starts as today: Home and four apps on a bar of five, Admin last', () => {
    const bar = arrangePhoneBar(AVAILABLE, null);
    expect(bar.order).toEqual(['home', 'agents', 'chat', 'mail', 'tasks', 'admin']);
    expect(bar.barSize).toBe(5);
  });

  it('keeps where the user moved Home, and that it is hidden', () => {
    const bar = arrangePhoneBar(AVAILABLE, {
      order: ['chat', 'mail', 'home', 'agents', 'tasks'],
      hidden: ['home'],
      barSize: 3,
    });
    expect(bar.order).toEqual(['chat', 'mail', 'home', 'agents', 'tasks', 'admin']);
    expect([...bar.hidden]).toEqual(['home']);
    expect(bar.barSize).toBe(3);
  });

  it('ignores a bar size it does not offer', () => {
    expect(arrangePhoneBar(AVAILABLE, { order: [], hidden: [], barSize: 9 }).barSize).toBe(5);
  });
});

describe('arrangePhoneBar with apps hidden or lost', () => {
  it('is never empty: Home comes back, else the first app', () => {
    const everything = { order: [], hidden: ['home', 'admin', 'agents', 'chat', 'mail', 'tasks'] as ModuleId[] };
    expect(arrangePhoneBar(AVAILABLE, everything).hidden.has('home')).toBe(false);
    const lost = arrangePhoneBar(['chat', 'mail'], everything);
    expect(lost.order.filter((id) => !lost.hidden.has(id))).toEqual(['chat']);
  });
});

describe('resetRail', () => {
  it('restores the app order and hidden apps, and keeps the choices of the phone', () => {
    const prev = { order: ['tasks', 'chat', 'home', 'agents', 'mail'] as ModuleId[], hidden: ['home', 'chat'] as ModuleId[], barSize: 3 };
    const apps: ModuleId[] = ['agents', 'chat', 'mail', 'tasks'];
    expect(resetRail(prev, apps)).toEqual({ order: ['agents', 'chat', 'home', 'mail', 'tasks'], hidden: ['home'], barSize: 3 });
    expect(resetRail({ order: ['tasks', 'agents'], hidden: ['chat'] }, apps)).toBeNull();
  });
});

describe('keepUnlisted', () => {
  it('a desktop reorder keeps the phone place of Home, its hidden state and the bar size', () => {
    const prev = { order: ['home', 'agents', 'chat'] as const, hidden: ['home', 'chat'] as const, barSize: 4 };
    const next = keepUnlisted({ ...prev, order: [...prev.order], hidden: [...prev.hidden] }, ['chat', 'agents'], new Set<ModuleId>());
    expect(next).toEqual({ order: ['home', 'chat', 'agents'], hidden: ['home'], barSize: 4 });
  });

  it('keeps apps the user cannot open right now', () => {
    const next = keepUnlisted({ order: ['meetings', 'chat', 'mail'], hidden: ['meetings'] }, ['mail', 'chat'], new Set(['chat']));
    expect(next).toEqual({ order: ['meetings', 'mail', 'chat'], hidden: ['chat', 'meetings'] });
  });
});
