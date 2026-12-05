import type { TimeZoneRow } from './timeZoneOptions';

/** Lower case, with underscores and runs of spaces read as one space: "New_York" and "new  york" are alike. */
export function normalizeSearchText(text: string): string {
  return text.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "+7", "+07", "+05:30", "+0530", "UTC+7" or "GMT-8", as minutes east of UTC. Null for anything else. */
export function parseOffsetQuery(query: string): number | null {
  const match = /^(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(query.replace(/ /g, ''));
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = match[3] === undefined ? 0 : Number(match[3]);
  if (hours > 14 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  return match[1] === '-' ? -total : total;
}

/**
 * The best tier a zone matches, 1 (best) to 5, or null. The query is already normalized and non-empty.
 * 1 exact city or full IANA id; 2 abbreviation (WIB, PST); 3 prefix of the id, the city or an IANA
 * segment; 4 current offset; 5 plain substring of the id or the city.
 * The abbreviation tier sits above the prefix tier so "PST" picks Los Angeles over the id "PST8PDT".
 */
export function timeZoneMatchTier(row: TimeZoneRow, query: string): number | null {
  const city = normalizeSearchText(row.city);
  const zone = normalizeSearchText(row.zone);
  // An offset query matches by offset only. Otherwise "GMT-8" would hit Etc/GMT-8, which is UTC+8.
  const offset = parseOffsetQuery(query);
  if (offset !== null) return offset === row.offsetMinutes ? 4 : null;
  if (query === city || query === zone) return 1;
  if (row.abbreviations.some((abbreviation) => normalizeSearchText(abbreviation) === query)) return 2;

  const segments = row.zone.split('/').map(normalizeSearchText);
  if (zone.startsWith(query) || city.startsWith(query) || segments.some((segment) => segment.startsWith(query))) {
    return 3;
  }

  if (zone.includes(query) || city.includes(query)) return 5;
  return null;
}

/**
 * Ranks time zone rows for a search, best tier first. Within a tier the input order is kept, so the
 * caller's sort (offset, then city) decides ties. An empty query returns every row in input order.
 * Nothing fuzzy: a query matches only by the tiers above.
 */
export function rankTimeZoneRows(rows: readonly TimeZoneRow[], search: string): TimeZoneRow[] {
  const query = normalizeSearchText(search);
  if (query === '') return [...rows];
  const tiers: TimeZoneRow[][] = [[], [], [], [], []];
  for (const row of rows) {
    const tier = timeZoneMatchTier(row, query);
    if (tier !== null) tiers[tier - 1].push(row);
  }
  return tiers.flat();
}
