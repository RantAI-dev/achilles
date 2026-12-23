import { describe, expect, test } from 'bun:test';
import { editText } from '../editText';
import { toolbarFormats } from '../numberFormats';
import { parseInput, toStoredText } from '../parseInput';
import { seeded } from './support/random';

const LOCALES = ['en-US', 'en-GB', 'id-ID'] as const;

describe('what the editor shows', () => {
  test('a formula as it is stored', () => {
    expect(editText('=A1+1', undefined, 'en-US')).toBe('=A1+1');
    expect(editText({ f: '=A1:A3', to: 'r3:c1' }, undefined, 'en-US')).toBe('=A1:A3');
  });

  test('a number in full, with the decimal sign of the locale', () => {
    expect(editText(1234567.891, '#,##0.00', 'en-US')).toBe('1234567.891');
    expect(editText(1234.5, '"Rp"#,##0', 'id-ID')).toBe('1234,5');
    expect(editText(-0.1, undefined, 'en-GB')).toBe('-0.1');
    expect(editText(0.0000001, undefined, 'en-US')).toBe('0.0000001');
    expect(editText(1e16, undefined, 'en-US')).toBe('1E+16');
    expect(editText(1.5e-30, undefined, 'id-ID')).toBe('1,5E-30');
  });

  test('a percent as a percent, without new digits', () => {
    expect(editText(0.125, '0.00%', 'en-US')).toBe('12.5%');
    expect(editText(0.07, '0%', 'en-US')).toBe('7%');
    expect(editText(-0.125, '0%', 'id-ID')).toBe('-12,5%');
  });

  test('a date in the short form of the locale', () => {
    expect(editText(45363, 'd-mmm-yyyy', 'en-US')).toBe('3/12/2024');
    expect(editText(45363, 'yyyy-mm-dd', 'en-GB')).toBe('12/03/2024');
    expect(editText(45363.75, 'm/d/yyyy', 'id-ID')).toBe('12/03/2024 18:00:00');
    expect(editText(45363, 'm/d/yyyy h:mm', 'en-US')).toBe('3/12/2024 0:00:00');
    expect(editText(0.5, 'h:mm', 'en-US')).toBe('12:00:00');
    expect(editText(60, 'm/d/yyyy', 'en-US')).toBe('2/29/1900');
  });

  test('a serial that is no date as a number', () => {
    expect(editText(-1, 'm/d/yyyy', 'en-US')).toBe('-1');
    expect(editText(0, 'm/d/yyyy', 'en-US')).toBe('0');
    expect(editText(3_000_000, 'm/d/yyyy', 'en-US')).toBe('3000000');
  });

  test('booleans in capitals', () => {
    expect(editText(true, undefined, 'en-US')).toBe('TRUE');
    expect(editText(false, undefined, 'id-ID')).toBe('FALSE');
  });

  test("text that would be read otherwise with its '", () => {
    expect(editText('hello', undefined, 'en-US')).toBe('hello');
    expect(editText('12', undefined, 'en-US')).toBe("'12");
    expect(editText('TRUE', undefined, 'en-US')).toBe("'TRUE");
    expect(editText("'=A1", undefined, 'en-US')).toBe("'=A1");
    expect(editText("''x", undefined, 'en-US')).toBe("''x");
    expect(editText('00123', undefined, 'en-US')).toBe('00123');
    expect(editText('1,5', undefined, 'en-US')).toBe('1,5');
    expect(editText('1,5', undefined, 'id-ID')).toBe("'1,5");
    expect(editText('12', '@', 'en-US')).toBe('12');
  });
});

describe('with a day and month without a year', () => {
  test("text that would be a date in some year gets its '", () => {
    for (const text of ['1/2', '12 Mar', '29 Feb']) expect(editText(text, undefined, 'en-US')).toBe(`'${text}`);
    expect(editText('30 Feb', undefined, 'en-US')).toBe('30 Feb');
  });

  test('a date shows its year', () => {
    expect(editText(45728, 'm/d/yyyy', 'en-US')).toBe('3/12/2025');
  });
});

describe('text that looks like a formula with a sign', () => {
  test("gets its '", () => {
    for (const text of ['+A1', '-SUM(1)', "+'S'!A1"]) expect(editText(text, undefined, 'en-US')).toBe(`'${text}`);
    expect(editText('+62 812', undefined, 'en-US')).toBe('+62 812');
  });
});

describe('reading the editor text again gives the stored value', () => {
  const read = (stored: number | boolean | string, numFmt: string | undefined, locale: string) => {
    const shown = editText(stored, numFmt, locale);
    // The same with and without a today, in a leap year and outside one.
    const results = [undefined, 2024, 2025].map((year) =>
      parseInput(shown, { locale, numFmt, today: year ? { year, month: 1, day: 1 } : undefined }),
    );
    const [first, ...others] = results.map((result) => (result.kind === 'value' ? result.value : result));
    for (const other of others) expect(other).toEqual(first);
    return { shown, value: first };
  };
  const check = (stored: number | boolean | string, numFmt: string | undefined, locale: string, expected = stored) => {
    const { shown, value } = read(stored, numFmt, locale);
    expect({ stored, numFmt, locale, shown, value }).toEqual({ stored, numFmt, locale, shown, value: expected });
  };

  const bits = new DataView(new ArrayBuffer(8));
  const anyNumber = (random: ReturnType<typeof seeded>): number => {
    const kind = random.below(5);
    if (kind === 0) return random.below(2_000_001) - 1_000_000;
    if (kind === 1) return (random.next() - 0.5) * 10 ** (random.below(40) - 20);
    if (kind === 2) return Math.round(random.next() * 1e6) / 100;
    if (kind === 3) return (random.below(2) ? 1 : -1) * Math.round(random.next() * 1e6) * 10 ** random.below(20);
    bits.setUint32(0, random.below(4_294_967_296));
    bits.setUint32(4, random.below(4_294_967_296));
    const raw = bits.getFloat64(0);
    return Number.isFinite(raw) && raw !== 0 ? raw : 1;
  };

  test.each(LOCALES)('numbers in %s', (locale) => {
    const random = seeded(11);
    const codes = toolbarFormats(locale);
    const formats = [undefined, codes.general, codes.number, codes.percent, codes.usd, codes.eur, codes.idr, codes.date, codes.time, codes.datetime];
    for (let run = 0; run < 3000; run += 1) check(anyNumber(random), random.pick(formats), locale);
  });

  test.each(LOCALES)('dates and times in %s', (locale) => {
    const random = seeded(12);
    const codes = toolbarFormats(locale);
    for (let run = 0; run < 2000; run += 1) {
      const day = 1 + random.below(2_958_465);
      check(day, codes.date, locale);
      check(day + random.below(86_400) / 86_400, codes.datetime, locale);
      check(random.below(86_400) / 86_400, codes.time, locale);
      check(day + random.next(), random.pick([codes.date, codes.datetime, codes.time]), locale);
    }
  });

  test.each(LOCALES)('booleans and texts in %s', (locale) => {
    const random = seeded(13);
    check(true, undefined, locale);
    check(false, undefined, locale);
    const pieces = ['0', '1', '2', '9', '.', ',', '-', '+', '/', ':', '%', '$', '€', 'Rp', '(', ')', ' ', "'", '=', 'e', 'E', 'a', 'M', 'PM', 'Mar', 'TRUE', 'A', '!', 'SUM(', '*'];
    for (let run = 0; run < 5000; run += 1) {
      const text = Array.from({ length: random.below(9) }, () => random.pick(pieces)).join('');
      const stored = toStoredText(text);
      // A stored string that starts with `=` is a formula, which `toStoredText` never gives.
      check(stored, undefined, locale, text);
    }
  });
});
