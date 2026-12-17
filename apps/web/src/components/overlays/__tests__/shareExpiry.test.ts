import { describe, expect, it } from 'bun:test';
import { expiryDateRange, pickedExpiry } from '../shareExpiry';

const DAY_MS = 86_400_000;
/** The local day a picked expiry lands on. */
const dayOf = (instant: string) => expiryDateRange(Date.parse(instant)).min;

describe('the expiry of a share link', () => {
  // Just after local midnight the limit, less its spare minute, falls on the day before.
  for (const [when, now] of [
    ['at noon', new Date(2026, 11, 18, 12, 0, 0).getTime()],
    ['just after midnight', new Date(2026, 11, 18, 0, 0, 20).getTime()],
  ] as const) {
    it(`keeps the last day offered, ${when}, and stays within 365 days`, () => {
      const { max } = expiryDateRange(now);
      const result = pickedExpiry(max, now) as { instant: string };
      expect(dayOf(result.instant)).toBe(max);
      expect(Date.parse(result.instant) - now).toBeLessThan(365 * DAY_MS);
    });
  }

  it('lasts through the picked day, and refuses no date, a past date and one too far', () => {
    const now = new Date(2026, 11, 18, 12, 0, 0).getTime();
    expect(pickedExpiry('2026-12-20', now)).toEqual({
      instant: new Date(2026, 11, 20, 23, 59, 59).toISOString(),
    });
    for (const date of ['', '2026-12-17', '2028-01-01']) expect(pickedExpiry(date, now)).toHaveProperty('error');
  });
});
