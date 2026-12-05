/** Rows for the time zone picker: the UTC offset, a city name and the search keywords. */

/** Abbreviations people search for. Intl gives only GMT+7 for Jakarta in en-US. */
const ZONE_ABBREVIATIONS: Readonly<Record<string, readonly string[]>> = {
  'Asia/Jakarta': ['WIB'],
  'Asia/Pontianak': ['WIB'],
  'Asia/Makassar': ['WITA'],
  'Asia/Jayapura': ['WIT'],
  'Asia/Kolkata': ['IST'],
  'Asia/Tokyo': ['JST'],
  'Asia/Shanghai': ['CST'],
  'Asia/Singapore': ['SGT'],
  'Europe/London': ['GMT', 'BST'],
  'Europe/Paris': ['CET', 'CEST'],
  'Europe/Berlin': ['CET', 'CEST'],
  'America/New_York': ['EST', 'EDT', 'ET'],
  'America/Chicago': ['CST', 'CDT', 'CT'],
  'America/Denver': ['MST', 'MDT', 'MT'],
  'America/Los_Angeles': ['PST', 'PDT', 'PT'],
  'Australia/Sydney': ['AEST', 'AEDT'],
  UTC: ['GMT', 'Coordinated Universal Time'],
};

export interface TimeZoneRow {
  zone: string;
  city: string;
  offsetMinutes: number;
  /** "UTC+07:00", or "UTC" for zero. */
  offsetLabel: string;
  /** Abbreviations people search for, such as WIB or PST. Empty when the zone has none listed. */
  abbreviations: readonly string[];
  /** Text the search matches: city, IANA id, abbreviations, and the offset in several forms. */
  keywords: string[];
}

/** Minutes east of UTC for `zone` at `at`. An unknown zone gives 0. */
export function zoneOffsetMinutes(zone: string, at: Date): number {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName')?.value;
    const match = part ? /GMT([+-])(\d{2}):(\d{2})/.exec(part) : null;
    if (!match) return 0;
    const sign = match[1] === '-' ? -1 : 1;
    return sign * (Number(match[2]) * 60 + Number(match[3]));
  } catch {
    return 0;
  }
}

export function formatOffset(minutes: number): string {
  if (minutes === 0) return 'UTC';
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

/** "America/Los_Angeles" becomes "Los Angeles". "UTC" stays "UTC". */
export function cityName(zone: string): string {
  const last = zone.split('/').pop() ?? zone;
  return last.replace(/_/g, ' ');
}

export function buildTimeZoneRow(zone: string, at: Date): TimeZoneRow {
  const offsetMinutes = zoneOffsetMinutes(zone, at);
  const offsetLabel = formatOffset(offsetMinutes);
  const hours = offsetMinutes / 60;
  const sign = offsetMinutes >= 0 ? '+' : '';
  const city = cityName(zone);
  const abbreviations = ZONE_ABBREVIATIONS[zone] ?? [];
  return {
    zone,
    city,
    offsetMinutes,
    offsetLabel,
    abbreviations,
    keywords: [
      city,
      zone,
      zone.replace(/_/g, ' '),
      offsetLabel,
      offsetLabel.replace('UTC', 'GMT'),
      `${sign}${hours}`,
      ...abbreviations,
    ],
  };
}

/** Rows sorted by offset, then by city. */
export function sortTimeZoneRows(rows: readonly TimeZoneRow[]): TimeZoneRow[] {
  return [...rows].sort(
    (a, b) => a.offsetMinutes - b.offsetMinutes || a.city.localeCompare(b.city) || a.zone.localeCompare(b.zone),
  );
}

/** A stored zone outside the committed list. It is shown as stored, with no offset. */
export function unknownZoneLabel(zone: string): string {
  return `${zone} (unknown zone)`;
}

/** Text shown on a row: "(UTC+07:00) Jakarta". */
export function rowLabel(row: TimeZoneRow): string {
  return `(${row.offsetLabel}) ${row.city}`;
}
