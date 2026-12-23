import { describe, expect, it } from 'bun:test';
import { inPersonalBucket } from '../personal';
import { serverLocation } from '../navigation';
import { buildWorkUrl } from '../../workShell/nav';

describe('My work in the connected shell', () => {
  it('uses Today at entry and roundtrips all five destinations', () => {
    expect(serverLocation('/tasks', '').view).toEqual({ kind: 'my', bucket: 'today' });
    for (const bucket of ['all', 'today', 'upcoming', 'overdue', 'completed'] as const) {
      const view = { kind: 'my' as const, bucket };
      const url = new URL(buildWorkUrl({ view, itemId: null }), 'https://app.invalid');
      expect(serverLocation(url.pathname, url.search).view).toEqual(view);
    }
  });

  it('uses the current calendar day, excludes epics and triage, and keeps unscheduled work in All', () => {
    const day = '2026-12-31';
    const row = { typeKey: 'task', dueOn: day, category: 'todo', isArchived: false };
    expect(inPersonalBucket(row, 'today', day)).toBe(true);
    expect(inPersonalBucket({ ...row, dueOn: '2027-01-01' }, 'upcoming', day)).toBe(true);
    expect(inPersonalBucket({ ...row, dueOn: '2026-12-30' }, 'overdue', day)).toBe(true);
    expect(inPersonalBucket({ ...row, dueOn: null }, 'upcoming', day)).toBe(false);
    expect(inPersonalBucket({ ...row, dueOn: null }, 'all', day)).toBe(true);
    expect(inPersonalBucket({ ...row, category: 'done' }, 'today', day)).toBe(false);
    expect(inPersonalBucket({ ...row, category: 'done' }, 'completed', day)).toBe(true);
    for (const patch of [{ typeKey: 'epic' }, { category: 'triage' }, { category: 'declined' }, { isArchived: true }]) {
      expect(inPersonalBucket({ ...row, ...patch }, 'all', day)).toBe(false);
    }
  });
});
