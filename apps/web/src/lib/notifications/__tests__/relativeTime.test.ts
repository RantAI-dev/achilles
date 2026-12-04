import { describe, expect, it } from 'bun:test';
import { formatRelative } from '../relativeTime';

describe('formatRelative', () => {
  const now = new Date(2026, 11, 10, 12, 0, 0); // 10 Dec 2026 12:00 local

  it('returns "now" under 1 minute', () => {
    const thirtySecsAgo = new Date(now.getTime() - 30_000).toISOString();
    expect(formatRelative(thirtySecsAgo, now)).toBe('now');
  });

  it('returns minutes under 60 minutes', () => {
    const fiveMinsAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
    expect(formatRelative(fiveMinsAgo, now)).toBe('5m');

    const fiftyNineMinsAgo = new Date(now.getTime() - 59 * 60_000).toISOString();
    expect(formatRelative(fiftyNineMinsAgo, now)).toBe('59m');
  });

  it('returns hours under 24 hours', () => {
    const threeHoursAgo = new Date(now.getTime() - 3 * 3_600_000).toISOString();
    expect(formatRelative(threeHoursAgo, now)).toBe('3h');

    const twentyThreeHoursAgo = new Date(now.getTime() - 23 * 3_600_000).toISOString();
    expect(formatRelative(twentyThreeHoursAgo, now)).toBe('23h');
  });

  it('returns days up to 6 days', () => {
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 3_600_000).toISOString();
    expect(formatRelative(twoDaysAgo, now)).toBe('2d');

    const sixDaysAgo = new Date(now.getTime() - 6 * 24 * 3_600_000).toISOString();
    expect(formatRelative(sixDaysAgo, now)).toBe('6d');
  });

  it('returns short date for 7 days or older', () => {
    const decOne = new Date(2026, 11, 1, 12, 0, 0).toISOString();
    expect(formatRelative(decOne, now)).toBe('1 Dec');
  });

  it('includes the year for a date in an earlier year', () => {
    const decOneLastYear = new Date(2025, 11, 1, 12, 0, 0).toISOString();
    expect(formatRelative(decOneLastYear, now)).toBe('1 Dec 2025');
  });
});
