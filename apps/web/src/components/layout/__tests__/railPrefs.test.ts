import { describe, expect, it } from 'bun:test';
import { arrangeRail, keepPhoneOnly, mergeShownOrder } from '../railPrefs';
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

describe('keepPhoneOnly', () => {
  it('a desktop reorder keeps the phone places of Home and Search, their hidden state and the bar size', () => {
    const prev = { order: ['home', 'agents', 'search', 'chat'] as const, hidden: ['search', 'chat'] as const, barSize: 4 };
    const next = keepPhoneOnly({ ...prev, order: [...prev.order], hidden: [...prev.hidden] }, ['chat', 'agents'], new Set<ModuleId>());
    expect(next).toEqual({ order: ['home', 'chat', 'search', 'agents'], hidden: ['search'], barSize: 4 });
  });
});
