import { describe, expect, it } from 'bun:test';
import { arrangeRail, mergeShownOrder } from '../railPrefs';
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
