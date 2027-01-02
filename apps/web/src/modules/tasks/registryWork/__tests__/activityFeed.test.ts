import { describe, expect, it } from 'bun:test';
import { feedMinutes, mergeActivity } from '../activityFeed';

const history = (id: string, timestamp: string) => ({ id, actorId: 'u1', text: id, timestamp });
const comment = (id: string, timestamp: string) => ({ id, authorId: 'u1', content: id, timestamp });
const ids = (feed: ReturnType<typeof mergeActivity>) => feed.map((row) => row.entry.id);
const at = { todayIso: '2026-12-01', nowMinutes: 112 }; // 01:52 on the workspace's today

describe('activity feed', () => {
  it('reads the stamps work carries relative to the workspace day and the current time', () => {
    expect(feedMinutes('09:12', '2026-12-01')).toBe(552);
    expect(feedMinutes('Today 09:12', '2026-12-01')).toBe(552);
    expect(feedMinutes('14:02:14', '2026-12-01')).toBe(842);
    expect(feedMinutes('Yesterday 16:20', '2026-12-01')).toBe(-1440 + 980);
    expect(feedMinutes('Nov 30, 16:20', '2026-12-01')).toBe(-1440 + 980);
    expect(feedMinutes('Nov 29', '2026-12-01')).toBe(-2880);
    expect(feedMinutes('2026-11-29', '2026-12-01')).toBe(-2880);
    expect(feedMinutes('2026-11-30T16:20:00Z', '2026-12-01')).toBe(-1440 + 980);
    // A later month than today's is last year's: Dec 5 seen on Jan 10 is 36 days back, not 329 ahead.
    expect(feedMinutes('Dec 5', '2027-01-10')).toBe(-36 * 1440);
    expect(feedMinutes('5m ago', '2026-12-01', 600)).toBe(595);
    expect(feedMinutes('2h ago', '2026-12-01', 600)).toBe(480);
    expect(feedMinutes('Just now', '2026-12-01', 600)).toBe(600);
    expect(feedMinutes('sometime')).toBe(null);
  });

  it('interleaves history and comments oldest first', () => {
    const feed = mergeActivity(
      [history('created', 'Nov 29'), history('moved', 'Yesterday 10:00'), history('assigned', '09:30')],
      [comment('first note', 'Nov 30, 16:20'), comment('second note', 'Today 09:12')],
      at,
    );
    expect(ids(feed)).toEqual(['created', 'moved', 'first note', 'second note', 'assigned']);
  });

  it('puts history before a comment with the same time', () => {
    expect(ids(mergeActivity([history('moved', 'Today 09:12')], [comment('note', 'Today 09:12')], at))).toEqual(['moved', 'note']);
  });

  it('keeps each list in its saved order, even when a stamp reads earlier or not at all', () => {
    const feed = mergeActivity(
      [history('a', 'Yesterday'), history('b', 'whenever')],
      [comment('c', 'Today 10:15'), comment('d', 'Today 11:02'), comment('posted', 'Today 01:52')],
      at,
    );
    expect(ids(feed)).toEqual(['a', 'b', 'c', 'd', 'posted']);
  });

  it('counts "ago" back from now, and puts "Just now" after every stamp with a time', () => {
    const feed = mergeActivity(
      [history('18m', '18m ago'), history('done', 'Just now')],
      [comment('ten', 'Today 00:30'), comment('eleven', 'Today 11:02')],
      at,
    );
    // 18 minutes before 01:52 is 01:34: after 00:30, before 11:02.
    expect(ids(feed)).toEqual(['ten', '18m', 'eleven', 'done']);
  });

  it('puts what was done in this visit last, in the order it was done', () => {
    const feed = mergeActivity(
      [history('seeded', 'Just now'), history('act-1767312000000-1-aa', 'Just now'), history('act-1767312060000-3-cc', 'Just now')],
      [comment('demo', 'Today 11:02'), comment('cmt-1767312030000-2-bb', 'Today 01:52')],
      at,
    );
    expect(ids(feed)).toEqual(['demo', 'seeded', 'act-1767312000000-1-aa', 'cmt-1767312030000-2-bb', 'act-1767312060000-3-cc']);
  });
});
