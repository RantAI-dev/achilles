import { describe, expect, it } from 'bun:test';
import { feedMinutes, mergeActivity } from '../activityFeed';

const history = (id: string, timestamp: string) => ({ id, actorId: 'u1', text: id, timestamp });
const comment = (id: string, timestamp: string) => ({ id, authorId: 'u1', content: id, timestamp });

describe('activity feed', () => {
  it('reads the stamps work carries relative to the workspace day', () => {
    expect(feedMinutes('09:12', '2026-12-01')).toBe(552);
    expect(feedMinutes('Today 09:12', '2026-12-01')).toBe(552);
    expect(feedMinutes('14:02:14', '2026-12-01')).toBe(842);
    expect(feedMinutes('Yesterday 16:20', '2026-12-01')).toBe(-1440 + 980);
    expect(feedMinutes('Nov 30, 16:20', '2026-12-01')).toBe(-1440 + 980);
    expect(feedMinutes('Nov 29', '2026-12-01')).toBe(-2880);
    expect(feedMinutes('Jan 5', '2026-12-01')).toBe(-330 * 1440);
    expect(feedMinutes('5m ago', '2026-12-01')).toBe(1435);
    expect(feedMinutes('sometime')).toBe(null);
  });

  it('interleaves history and comments oldest first', () => {
    const feed = mergeActivity(
      [history('created', 'Nov 29'), history('moved', 'Yesterday 10:00'), history('assigned', '09:30')],
      [comment('first note', 'Nov 30, 16:20'), comment('second note', 'Today 09:12')],
    );
    expect(feed.map((row) => (row.kind === 'history' ? row.entry.text : row.entry.content))).toEqual([
      'created',
      'moved',
      'first note',
      'second note',
      'assigned',
    ]);
  });

  it('keeps an unreadable stamp after the entry before it', () => {
    const feed = mergeActivity([history('a', 'Yesterday'), history('b', 'whenever')], [comment('c', 'Today 08:00')]);
    expect(feed.map((row) => row.entry.id)).toEqual(['a', 'b', 'c']);
  });
});
