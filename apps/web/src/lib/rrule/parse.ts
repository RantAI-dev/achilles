import {
  addMonthsClamped,
  compareDate,
  isoWeekday,
  parseCompactDate,
  parseCompactUtcInstant,
  parseIsoDate,
  parseIsoLocalDateTime,
} from './date';
import { candidatesForPeriod, expandRule, week0MondayFor } from './expand';
import type { ByDayEntry, Freq, ParseResult, Rule, SeriesStart, UntilSpec } from './types';
import { formatterFor, resolveWallClock } from './zone';

const WEEKDAY_MAP: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};
const WEEKDAY_NAMES = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const ALLOWED_KEYS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'COUNT', 'UNTIL']);
const ALLOWED_FREQS = new Set<Freq>(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);

const INT_RE = /^(0|[1-9][0-9]*)$/;
const BYDAY_ITEM_RE = /^(-?[1-9][0-9]*|0)?(MO|TU|WE|TH|FR|SA|SU)$/;
const BYMONTHDAY_ITEM_RE = /^(0|-?[1-9][0-9]*)$/;

function fail(code: string): ParseResult {
  return { ok: false, code };
}

function parseByDay(raw: string): ByDayEntry[] | null {
  const items = raw.split(',');
  const seen = new Set<string>();
  const out: ByDayEntry[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) return null;
    const m = BYDAY_ITEM_RE.exec(item);
    if (!m) return null;
    seen.add(item);
    const ordinal = m[1] !== undefined ? Number(m[1]) : null;
    out.push({ ordinal, weekday: WEEKDAY_MAP[m[2]] });
  }
  return out;
}

function parseByMonthDay(raw: string): number[] | null {
  const items = raw.split(',');
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of items) {
    if (!item || !BYMONTHDAY_ITEM_RE.test(item)) return null;
    const n = Number(item);
    if (seen.has(n)) return null;
    seen.add(n);
    out.push(n);
  }
  return out;
}

export function parseRule(
  raw: string,
  start: SeriesStart,
  hasRoom: boolean,
  mode: 'input' | 'stored' = 'input',
): ParseResult {
  if (raw.length === 0 || raw.length > 500) return fail('invalid_format');

  // Phase 1: syntax & key/value format (invalid_format)
  const rawParts = raw.split(';');
  const kv = new Map<string, string>();
  for (const part of rawParts) {
    if (part.length === 0) return fail('invalid_format');
    const eq = part.indexOf('=');
    if (eq <= 0 || part.indexOf('=', eq + 1) !== -1) return fail('invalid_format');
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (!/^[A-Z]+$/.test(key) || !/^[A-Z0-9,-]+$/.test(val)) return fail('invalid_format');
    if (kv.has(key)) return fail('invalid_format');
    kv.set(key, val);
  }

  const freqRaw = kv.get('FREQ');
  if (!freqRaw || !/^[A-Z]+$/.test(freqRaw)) return fail('invalid_format');

  let interval = 1;
  const intervalRaw = kv.get('INTERVAL');
  if (intervalRaw !== undefined) {
    if (!INT_RE.test(intervalRaw)) return fail('invalid_format');
    interval = Number(intervalRaw);
  }

  let count: number | null = null;
  const countRaw = kv.get('COUNT');
  if (countRaw !== undefined) {
    if (!INT_RE.test(countRaw)) return fail('invalid_format');
    count = Number(countRaw);
  }

  const untilRaw = kv.get('UNTIL');
  if (count !== null && untilRaw !== undefined) return fail('invalid_format');

  let until: UntilSpec | null = null;
  if (untilRaw !== undefined) {
    if (start.kind === 'timed') {
      const ms = parseCompactUtcInstant(untilRaw);
      if (ms === null) return fail('invalid_format');
      until = { kind: 'instant', ms, raw: untilRaw };
    } else {
      const date = parseCompactDate(untilRaw);
      if (date === null) return fail('invalid_format');
      until = { kind: 'date', date, raw: untilRaw };
    }
  }

  let byDay: ByDayEntry[] | null = null;
  const byDayRaw = kv.get('BYDAY');
  if (byDayRaw !== undefined) {
    byDay = parseByDay(byDayRaw);
    if (!byDay) return fail('invalid_format');
  }

  let byMonthDay: number[] | null = null;
  const byMonthDayRaw = kv.get('BYMONTHDAY');
  if (byMonthDayRaw !== undefined) {
    byMonthDay = parseByMonthDay(byMonthDayRaw);
    if (!byMonthDay) return fail('invalid_format');
  }

  // Validate start shape
  const startDt = start.kind === 'timed' ? parseIsoLocalDateTime(start.startLocal) : null;
  const formatter = start.kind === 'timed' ? formatterFor(start.timeZone) : null;
  const startOn = start.kind === 'allDay' ? parseIsoDate(start.startOn) : null;
  const endOn = start.kind === 'allDay' ? parseIsoDate(start.endOn) : null;
  if (start.kind === 'timed' && (!startDt || !formatter)) return fail('invalid_format');
  if (start.kind === 'allDay' && (!startOn || !endOn)) return fail('invalid_format');

  // Phase 2: subset rules (unsupported)
  for (const key of kv.keys()) {
    if (!ALLOWED_KEYS.has(key)) return fail('unsupported');
  }
  if (!ALLOWED_FREQS.has(freqRaw as Freq)) return fail('unsupported');
  const freq = freqRaw as Freq;

  if (freq === 'DAILY' || freq === 'YEARLY') {
    if (byDay !== null || byMonthDay !== null) return fail('unsupported');
  } else if (freq === 'WEEKLY') {
    if (byMonthDay !== null) return fail('unsupported');
    if (byDay && byDay.some((b) => b.ordinal !== null)) return fail('unsupported');
  } else if (freq === 'MONTHLY') {
    if (byDay !== null && byMonthDay !== null) return fail('unsupported');
    if (byDay && byDay.some((b) => b.ordinal === null)) return fail('unsupported');
  }

  // Phase 3: bounds (out_of_range)
  if (interval < 1 || interval > 100) return fail('out_of_range');
  if (count !== null) {
    if (count < 1) return fail('out_of_range');
    if (mode === 'input' && count > 500) return fail('out_of_range');
  }
  if (freq === 'MONTHLY' && byDay) {
    for (const b of byDay) {
      if (b.ordinal === null || b.ordinal === 0 || b.ordinal < -5 || b.ordinal > 5) {
        return fail('out_of_range');
      }
    }
  }
  if (byMonthDay) {
    for (const d of byMonthDay) {
      if (d > 31 || (d < 1 && d !== -1)) return fail('out_of_range');
    }
  }

  const startDate = startDt ? { year: startDt.year, month: startDt.month, day: startDt.day } : startOn!;
  if (until) {
    if (until.kind === 'instant') {
      const startMs = resolveWallClock(startDt!, formatter!);
      if (until.ms < startMs) return fail('out_of_range');
      if (mode === 'input') {
        const limitDate = addMonthsClamped(startDate, 60);
        const limitMs = resolveWallClock(
          { ...limitDate, hour: startDt!.hour, minute: startDt!.minute, second: startDt!.second },
          formatter!,
        );
        if (until.ms > limitMs) return fail('out_of_range');
      }
    } else {
      if (compareDate(until.date, startDate) < 0) return fail('out_of_range');
      if (mode === 'input') {
        const limitDate = addMonthsClamped(startDate, 60);
        if (compareDate(until.date, limitDate) > 0) return fail('out_of_range');
      }
    }
  }

  const rule: Rule = { freq, interval, byDay, byMonthDay, count, until };

  // Phase 4: DTSTART must be occurrence 0 (start_not_in_rule)
  if (freq === 'WEEKLY' && byDay) {
    const startWd = isoWeekday(startDate);
    if (!byDay.some((b) => b.weekday === startWd)) return fail('start_not_in_rule');
  } else if (freq === 'MONTHLY') {
    const period0 = candidatesForPeriod(rule, startDate, week0MondayFor(startDate), 0);
    if (!period0.some((d) => compareDate(d, startDate) === 0)) return fail('start_not_in_rule');
  }

  // Phase 5: room rules
  if (hasRoom) {
    if (count === null && until === null) return fail('room_series_unbounded');
    const occurrences = expandRule(rule, start);
    if (occurrences.length > 365) return fail('out_of_range');

    if (occurrences.length > 0) {
      const limitDate = addMonthsClamped(startDate, 12);
      if (start.kind === 'timed') {
        const limitMs = resolveWallClock(
          { ...limitDate, hour: startDt!.hour, minute: startDt!.minute, second: startDt!.second },
          formatter!,
        );
        const last = occurrences[occurrences.length - 1] as { startAt: string; endAt: string };
        if (Date.parse(last.startAt) > limitMs) return fail('out_of_range');

        for (let i = 0; i < occurrences.length - 1; i++) {
          const cur = occurrences[i] as { startAt: string; endAt: string };
          const next = occurrences[i + 1] as { startAt: string; endAt: string };
          if (Date.parse(cur.endAt) > Date.parse(next.startAt)) return fail('overlapping_occurrences');
        }
      } else {
        const last = occurrences[occurrences.length - 1] as { startOn: string; endOn: string };
        if (compareDate(parseIsoDate(last.startOn)!, limitDate) > 0) return fail('out_of_range');

        for (let i = 0; i < occurrences.length - 1; i++) {
          const cur = occurrences[i] as { startOn: string; endOn: string };
          const next = occurrences[i + 1] as { startOn: string; endOn: string };
          if (compareDate(parseIsoDate(cur.endOn)!, parseIsoDate(next.startOn)!) >= 0) {
            return fail('overlapping_occurrences');
          }
        }
      }
    }
  }

  return { ok: true, rule };
}

function compareByDay(a: ByDayEntry, b: ByDayEntry): number {
  if (a.weekday !== b.weekday) return a.weekday - b.weekday;
  const ao = a.ordinal ?? 0;
  const bo = b.ordinal ?? 0;
  if (ao > 0 && bo < 0) return -1;
  if (ao < 0 && bo > 0) return 1;
  return ao - bo;
}

function compareByMonthDay(a: number, b: number): number {
  if (a === -1 && b !== -1) return 1;
  if (b === -1 && a !== -1) return -1;
  return a - b;
}

export function canonicalRule(rule: Rule): string {
  const parts: string[] = [`FREQ=${rule.freq}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.byDay) {
    const formatted = [...rule.byDay]
      .sort(compareByDay)
      .map((b) => `${b.ordinal !== null ? b.ordinal : ''}${WEEKDAY_NAMES[b.weekday]}`)
      .join(',');
    parts.push(`BYDAY=${formatted}`);
  }
  if (rule.byMonthDay) {
    const sorted = [...rule.byMonthDay].sort(compareByMonthDay);
    parts.push(`BYMONTHDAY=${sorted.join(',')}`);
  }
  if (rule.count !== null) parts.push(`COUNT=${rule.count}`);
  if (rule.until !== null) parts.push(`UNTIL=${rule.until.raw}`);
  return parts.join(';');
}
