export type SeriesStart =
  | { kind: 'timed'; startLocal: string; timeZone: string; durationMinutes: number }
  | { kind: 'allDay'; startOn: string; endOn: string };

export type Occurrence = { startAt: string; endAt: string } | { startOn: string; endOn: string };

export type Window = { fromAt: string; toAt: string } | { fromOn: string; toOn: string };

export type Freq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export interface ByDayEntry {
  ordinal: number | null;
  /** ISO weekday: 1 = Monday .. 7 = Sunday. */
  weekday: number;
}

export interface CivilDate {
  year: number;
  month: number;
  day: number;
}

export interface CivilDateTime extends CivilDate {
  hour: number;
  minute: number;
  second: number;
}

export type UntilSpec =
  | { kind: 'instant'; ms: number; raw: string }
  | { kind: 'date'; date: CivilDate; raw: string };

export interface Rule {
  readonly freq: Freq;
  readonly interval: number;
  readonly byDay: readonly ByDayEntry[] | null;
  readonly byMonthDay: readonly number[] | null;
  readonly count: number | null;
  readonly until: UntilSpec | null;
}

export type ParseResult = { ok: true; rule: Rule } | { ok: false; code: string };
