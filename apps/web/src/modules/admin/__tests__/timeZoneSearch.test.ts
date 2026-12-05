import { describe, expect, it } from 'bun:test';
import { TIME_ZONES } from '../memberProfile';
import { buildTimeZoneRow, sortTimeZoneRows } from '../timeZoneOptions';
import { rankTimeZoneRows } from '../timeZoneSearch';

// June: no daylight saving in Jakarta, Kolkata or Tokyo, and Los Angeles is on PDT (-07:00).
const AT = new Date('2026-06-01T00:00:00.000Z');
const ROWS = sortTimeZoneRows(TIME_ZONES.map((zone) => buildTimeZoneRow(zone, AT)));

function firstZone(query: string): string | undefined {
  return rankTimeZoneRows(ROWS, query)[0]?.zone;
}

describe('rankTimeZoneRows', () => {
  it('puts the exact city first, even when other zones contain the word', () => {
    expect(firstZone('Tokyo')).toBe('Asia/Tokyo');
    expect(firstZone('Jakarta')).toBe('Asia/Jakarta');
    expect(firstZone('new york')).toBe('America/New_York');
  });

  it('ranks an abbreviation first: PST is Los Angeles, WIB is Jakarta', () => {
    expect(firstZone('PST')).toBe('America/Los_Angeles');
    expect(firstZone('WIB')).toBe('Asia/Jakarta');
    expect(rankTimeZoneRows(ROWS, 'WIB').map((r) => r.zone)).toEqual(['Asia/Jakarta', 'Asia/Pontianak']);
  });

  it('matches a prefix of the city or of an IANA segment', () => {
    expect(firstZone('new yor')).toBe('America/New_York');
    expect(firstZone('asia/jak')).toBe('Asia/Jakarta');
  });

  it('matches the offset in each written form', () => {
    for (const query of ['+7', '+07', 'UTC+7', 'GMT+7', 'utc +07:00']) {
      const zones = rankTimeZoneRows(ROWS, query).map((r) => r.zone);
      expect(zones).toContain('Asia/Jakarta');
      expect(rankTimeZoneRows(ROWS, query).every((r) => r.offsetMinutes === 7 * 60)).toBe(true);
    }
  });

  it('matches a half-hour offset such as +05:30 to Kolkata or Calcutta', () => {
    const zones = rankTimeZoneRows(ROWS, '+05:30').map((r) => r.zone);
    expect(zones.some((z) => z === 'Asia/Kolkata' || z === 'Asia/Calcutta')).toBe(true);
  });

  it('matches negative offsets with a GMT prefix', () => {
    const rows = rankTimeZoneRows(ROWS, 'GMT-8');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.offsetMinutes === -8 * 60)).toBe(true);
  });

  it('is case-insensitive and reads underscores as spaces', () => {
    expect(rankTimeZoneRows(ROWS, 'NEW_YORK').map((r) => r.zone)).toEqual(rankTimeZoneRows(ROWS, 'new york').map((r) => r.zone));
    expect(firstZone('  tOKYO  ')).toBe('Asia/Tokyo');
  });

  it('does not match fuzzy or subsequence text', () => {
    expect(rankTimeZoneRows(ROWS, 'tkyo').map((r) => r.zone)).not.toContain('Asia/Tokyo');
    expect(rankTimeZoneRows(ROWS, 'jkt').map((r) => r.zone)).not.toContain('Asia/Jakarta');
  });

  it('returns nothing for text that matches no zone', () => {
    expect(rankTimeZoneRows(ROWS, 'zzzz')).toEqual([]);
  });

  it('keeps the list order within a tier', () => {
    // Bangkok and Jakarta share +07:00; both match "+7" in tier 4, so the earlier row (by city) leads.
    const zones = rankTimeZoneRows(ROWS, '+7').map((r) => r.zone);
    expect(zones.indexOf('Asia/Bangkok')).toBeLessThan(zones.indexOf('Asia/Jakarta'));
  });

  it('falls back to a plain substring of the city or id last', () => {
    // "apore" sits inside the city "Singapore", a tier 5 match, so it is listed.
    const zones = rankTimeZoneRows(ROWS, 'apore').map((r) => r.zone);
    expect(zones).toContain('Asia/Singapore');
    expect(zones.every((z) => z.toLowerCase().includes('apore'))).toBe(true);
  });

  it('returns every row for an empty query', () => {
    expect(rankTimeZoneRows(ROWS, '   ')).toHaveLength(ROWS.length);
  });
});
