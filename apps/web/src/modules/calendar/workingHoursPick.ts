import { formatHour } from '../../lib/schedule';

/** Half-hour steps from `from` to `to`, plus `keep` when it falls between steps (a profile's 08:15). */
export function hourOptions(from: number, to: number, keep?: number) {
  const values: number[] = [];
  for (let h = from; h <= to; h += 0.5) values.push(h);
  if (keep !== undefined && keep >= from && keep <= to && !values.includes(keep)) values.push(keep);
  return values.sort((x, y) => x - y).map((h) => ({ value: String(h), label: formatHour(h) }));
}

/**
 * The hours after a pick. End only offers times after the start; a start moved to or past the end
 * carries the end along, keeping the length of the day (capped at 24:00), as calendar apps do.
 */
export function nextHours(current: { start: number; end: number }, pick: { start?: number; end?: number }) {
  const start = pick.start ?? current.start;
  let end = pick.end ?? current.end;
  if (end <= start) end = Math.min(24, start + (current.end - current.start));
  if (end <= start) end = Math.min(24, start + 0.5);
  return { start, end };
}
