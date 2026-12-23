import { dayFirst, type Locale } from './locale';
import { dateCode } from './numberFormats';
import type { Parsed } from './parseNumber';
import { dateToSerial } from './serialDate';

export const DAY_SECONDS = 86_400;
/** No date or time is longer, and the search for one in a long text is slow. */
const MAX_TEXT = 64;

const MONTHS = new Map<string, number>(
  [
    'jan january januari',
    'feb february februari',
    'mar march maret',
    'apr april',
    'may mei',
    'jun june juni',
    'jul july juli',
    'aug august agu agt ags agustus',
    'sep sept september',
    'oct october okt oktober',
    'nov november',
    'dec december des desember',
  ].flatMap((names, index) => names.split(' ').map((name): [string, number] => [name, index + 1])),
);

const TIME = /^(\d{1,2})(?::(\d{2})(?::(\d{2}(?:\.\d+)?))?)?(?:\s*([ap])m)?$/i;

function parseTime(text: string): { fraction: number; seconds: boolean; halfDay: boolean } | null {
  const match = TIME.exec(text);
  if (!match) return null;
  const [, hourText, minuteText, secondText, half] = match;
  if (minuteText === undefined && !half) return null;
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  const second = Number(secondText ?? 0);
  if (minute > 59 || second >= 60) return null;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
  } else if (hour > 23) return null;
  return { fraction: (hour * 3600 + minute * 60 + second) / DAY_SECONDS, seconds: secondText !== undefined, halfDay: !!half };
}

/** 00 to 29 is this century, 30 to 99 the last, as Excel reads them. */
function fullYear(text: string): number {
  const year = Number(text);
  if (text.length > 2) return year;
  return year < 30 ? 2000 + year : 1900 + year;
}

/** The year of a day and month typed without one. */
export interface Today {
  year: number;
  month: number;
  day: number;
}

function parseDay(text: string, locale: Locale, today?: Today): Parsed | null {
  const found = (year: string, month: number | undefined, day: string, numFmt: string): Parsed | null => {
    const value = month === undefined ? null : dateToSerial(fullYear(year), month, Number(day));
    return value === null ? null : { value, numFmt };
  };

  let match = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(text);
  if (match) return found(match[1], Number(match[3]), match[4], 'yyyy-mm-dd');
  match = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})$/.exec(text);
  if (match) {
    const [, first, , second, year] = match;
    const [day, month] = dayFirst(locale) ? [first, second] : [second, first];
    return found(year, Number(month), day, dateCode(locale));
  }
  match = /^(\d{1,2})[\s-]+([a-z]+)\.?(?:,\s*|[\s-]+)(\d{4}|\d{2})$/i.exec(text);
  if (match) return found(match[3], MONTHS.get(match[2].toLowerCase()), match[1], 'd-mmm-yyyy');
  match = /^([a-z]+)\.?\s+(\d{1,2})(?:,\s*|\s+)(\d{4}|\d{2})$/i.exec(text);
  if (match) return found(match[3], MONTHS.get(match[1].toLowerCase()), match[2], 'd-mmm-yyyy');
  if (!today) return null;

  const thisYear = (month: number | undefined, day: string) => found(String(today.year), month, day, dateCode(locale));
  match = /^(\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (match) {
    const [day, month] = dayFirst(locale) ? [match[1], match[2]] : [match[2], match[1]];
    return thisYear(Number(month), day);
  }
  match = /^(\d{1,2})[\s-]+([a-z]+)\.?$/i.exec(text);
  if (match) return thisYear(MONTHS.get(match[2].toLowerCase()), match[1]);
  match = /^([a-z]+)\.?\s+(\d{1,2})$/i.exec(text);
  if (match) return thisYear(MONTHS.get(match[1].toLowerCase()), match[2]);
  return null;
}

/** A date, a time or both; `text` is trimmed. */
export function parseDate(text: string, locale: Locale, today?: Today): Parsed | null {
  if (text.length > MAX_TEXT) return null;
  const time = parseTime(text);
  if (time) {
    const clock = time.seconds ? 'h:mm:ss' : 'h:mm';
    return { value: time.fraction, numFmt: time.halfDay ? `${clock} AM/PM` : clock };
  }
  const day = parseDay(text, locale, today);
  if (day) return day;
  const both = /^(.+?)(?:\s+|(?<=\d)T)(\d{1,2}(?::\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:\s*[ap]m)?)$/i.exec(text);
  const date = both && parseDay(both[1], locale, today);
  const at = both && parseTime(both[2]);
  if (!date || !at) return null;
  return { value: date.value + at.fraction, numFmt: `${date.numFmt} ${at.seconds ? 'h:mm:ss' : 'h:mm'}` };
}
