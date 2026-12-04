import { describe, expect, it } from 'bun:test';
import { buildTimeZoneRow, formatOffset, rowLabel, sortTimeZoneRows, zoneOffsetMinutes } from '../timeZoneOptions';

const AT = new Date('2026-06-01T00:00:00.000Z');

describe('time zone rows', () => {
  it('reads the UTC offset of a zone at the given instant', () => {
    expect(zoneOffsetMinutes('Asia/Jakarta', AT)).toBe(7 * 60);
    expect(zoneOffsetMinutes('Asia/Kolkata', AT)).toBe(5 * 60 + 30);
    expect(zoneOffsetMinutes('UTC', AT)).toBe(0);
  });

  it('formats the offset as UTC+HH:MM, or plain UTC for zero', () => {
    expect(formatOffset(7 * 60)).toBe('UTC+07:00');
    expect(formatOffset(-(8 * 60))).toBe('UTC-08:00');
    expect(formatOffset(0)).toBe('UTC');
  });

  it('labels a row with the offset first and a city name', () => {
    expect(rowLabel(buildTimeZoneRow('Asia/Jakarta', AT))).toBe('(UTC+07:00) Jakarta');
    expect(rowLabel(buildTimeZoneRow('America/Los_Angeles', AT))).toBe('(UTC-07:00) Los Angeles');
  });

  it('matches the city, the IANA id, an abbreviation and the offset', () => {
    const jakarta = buildTimeZoneRow('Asia/Jakarta', AT);
    expect(jakarta.keywords).toContain('Jakarta');
    expect(jakarta.keywords).toContain('Asia/Jakarta');
    expect(jakarta.keywords).toContain('WIB');
    expect(jakarta.keywords).toContain('+7');
    expect(jakarta.keywords).toContain('UTC+07:00');
    const la = buildTimeZoneRow('America/Los_Angeles', AT);
    expect(la.keywords).toContain('PST');
  });

  it('sorts by offset, then by city', () => {
    const rows = ['Asia/Tokyo', 'Asia/Jakarta', 'Europe/Paris', 'Asia/Bangkok'].map((z) => buildTimeZoneRow(z, AT));
    const sorted = sortTimeZoneRows(rows);
    const offsets = sorted.map((r) => r.offsetMinutes);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    // Bangkok and Jakarta share +07:00, so Bangkok comes first by name.
    expect(sorted.findIndex((r) => r.city === 'Bangkok')).toBeLessThan(sorted.findIndex((r) => r.city === 'Jakarta'));
  });
});
