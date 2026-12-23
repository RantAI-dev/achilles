import { describe, expect, test } from 'bun:test';
import { parseInput, toStoredText } from '../parseInput';

const read = (text: string, locale = 'en-US', numFmt?: string) => parseInput(text, { locale, numFmt });
const value = (v: number | boolean | string, numFmt?: string) =>
  numFmt === undefined ? { kind: 'value' as const, value: v } : { kind: 'value' as const, value: v, numFmt };
/** The 1900 system serial of a date after February 1900. */
const serial = (y: number, m: number, d: number) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000;

describe('empty, formula and text', () => {
  test('tells the three apart', () => {
    expect(read('')).toEqual({ kind: 'empty' });
    expect(read('=SUM(A1:A3)')).toEqual({ kind: 'formula', text: '=SUM(A1:A3)' });
    expect(read('hello world')).toEqual(value('hello world'));
    expect(read('  ')).toEqual(value('  '));
  });

  test.each(['=', '-', '+', 'a', '$', '%', '.', ',', '()', 'Rp', 'e5', '1e', '1-', '1..2', '12abc', '1,23', '--5', '(-5)', 'Infinity', 'NaN', '0x10'])(
    'keeps %p as text',
    (text) => expect(read(text)).toEqual(value(text)),
  );

  test("a leading apostrophe forces text and is not part of it", () => {
    expect(read("'12")).toEqual(value('12'));
    expect(read("'=A1")).toEqual(value('=A1'));
    expect(read("''x")).toEqual(value("'x"));
    expect(read("'TRUE")).toEqual(value('TRUE'));
  });

  test('toStoredText keeps text that looks like a formula or an escape literal', () => {
    expect(toStoredText('=A1')).toBe("'=A1");
    expect(toStoredText("'x")).toBe("''x");
    expect(toStoredText('12')).toBe('12');
    expect(toStoredText('plain')).toBe('plain');
  });

  test.each(['00123', '-007', '007.5', '1234567890123456', '1,234,567,890,123,456', '$1234567890123456'])(
    'keeps %p as text, so no digit is lost',
    (text) => expect(read(text)).toEqual(value(text)),
  );

  test('a cell with the text format takes everything as text', () => {
    for (const text of ['12', '=A1', "'x", 'TRUE', '1/2/2024', '50%']) expect(read(text, 'en-US', '@')).toEqual(value(text));
    expect(read('', 'en-US', '@')).toEqual({ kind: 'empty' });
  });
});

describe('a formula that starts with a sign', () => {
  test.each([
    '+A1', '-A1', '+a1', '+$A$1', '-AB$12', '+XFD1048576', '+ZZZ9999999', '+A1+B1', '-A1*2', '+A1:B3', '+A1 + 2', '-A1%', '+A1&"x"',
    '+SUM(A1:A3)', '-sum(1,2)', '+LOG10(2)', '+_xlfn.XLOOKUP(1)', "+'Sheet 2'!A1", "-'It''s'!B2",
  ])('%p', (text) => {
    expect(read(text)).toEqual({ kind: 'formula', text: `=${text}` });
    expect(read(text, 'id-ID')).toEqual({ kind: 'formula', text: `=${text}` });
  });

  test.each([
    '-', '+', '--A1', '+-A1', '- A1', '+ SUM(1)', '+62 812 3456 7890', '+62-812-3456', '+ABCD1', '+A12345678', '+A', '+A1B', '+H2O',
    '+A1 more', '-A1.', '+SUM', '+SUM (1)', '+1(2)', '+Sheet 2', "+'open", "+'Sheet 2' A1", '- item (one)', '-TRUE', ' +A1',
  ])('%p stays text', (text) => {
    expect(read(text)).toEqual(value(text));
  });

  test.each([
    '+(1+2)', '-(A1+B1)*2', '+(A1)', '+(62)*2', '+((1+2)*3)', '+(1+2) * 3', '-(A1)%', '+(A1)-(B1)', '+(A1&")")', "+(')'!A1)", '+("(")', '+("say ""(""")',
  ])('a sign and a bracket that closes make %p one', (text) => {
    expect(read(text)).toEqual({ kind: 'formula', text: `=${text}` });
  });

  test.each([
    '+(62) 812 3456', '+62 (812) 3456', '+(62)-812-3456', '+(62)', '-(62) 812 3456', '+(62 21) 555.1234', '+(62) (812)-3456', '+()', '-(5)',
    '+(hello) world', '+(1+2', '+((1)', '+(A1) B1', '+(A1&")"', '+(")', '+(1+2)x',
  ])('%p, a telephone number or a note, stays text', (text) => {
    expect(read(text)).toEqual(value(text));
  });

  test('a long text is read without trouble', () => {
    for (const text of [`+(${'('.repeat(30_000)}`, `+(1)${' '.repeat(30_000)}x`, `+("${'"'.repeat(30_001)}`, `a${' '.repeat(30_000)}b`, `1${' '.repeat(30_000)}b`]) {
      expect(read(text)).toEqual(value(text));
    }
  });

  test('a number with a sign stays a number', () => {
    expect(read('+5')).toEqual(value(5));
    expect(read('-12.5%')).toEqual(value(-0.125, '0.00%'));
    expect(read('-Rp5', 'id-ID')).toEqual(value(-5, '"Rp"#,##0'));
    expect(read('+Rp5000', 'id-ID')).toEqual(value(5000, '"Rp"#,##0'));
  });

  test('is text after an apostrophe and in a text cell', () => {
    expect(read("'+A1")).toEqual(value('+A1'));
    expect(read('+A1', 'en-US', '@')).toEqual(value('+A1'));
  });
});

describe('booleans', () => {
  test('in any case', () => {
    expect(read('TRUE')).toEqual(value(true));
    expect(read('false')).toEqual(value(false));
    expect(read(' True ', 'id-ID')).toEqual(value(true));
  });
});

describe('numbers', () => {
  test.each<[string, string, number, string | undefined]>([
    ['en-US', '12', 12, undefined],
    ['en-US', '-12.5', -12.5, undefined],
    ['en-US', '+3', 3, undefined],
    ['en-US', '.5', 0.5, undefined],
    ['en-US', '5.', 5, undefined],
    ['en-US', '0.00', 0, undefined],
    ['en-US', '-0', 0, undefined],
    ['en-US', ' 42 ', 42, undefined],
    ['en-US', '1,234', 1234, '#,##0'],
    ['en-US', '1,234,567.25', 1234567.25, '#,##0.00'],
    ['en-US', '(45)', -45, undefined],
    ['en-US', '(1,200.50)', -1200.5, '#,##0.00'],
    ['en-US', '1.5E3', 1500, '0.00E+00'],
    ['en-US', '2e-3', 0.002, '0.00E+00'],
    ['en-US', '0.30000000000000004', 0.30000000000000004, undefined],
    ['en-GB', '1,234.5', 1234.5, '#,##0.00'],
    ['id-ID', '1.234', 1234, '#,##0'],
    ['id-ID', '1.234,5', 1234.5, '#,##0.00'],
    ['id-ID', '-12,5', -12.5, undefined],
    ['de-DE', '1,234.5', 1234.5, '#,##0.00'],
  ])('%s %p', (locale, text, number, numFmt) => {
    expect(read(text, locale)).toEqual(value(number, numFmt));
  });

  test('a minus zero is stored as zero', () => {
    const result = read('-0');
    expect(result.kind === 'value' && Object.is(result.value, 0)).toBe(true);
  });

  test('a number too large to hold stays text', () => {
    expect(read('1e999')).toEqual(value('1e999'));
  });

  test('keeps the format a cell already has', () => {
    expect(read('1,234', 'en-US', '0.0')).toEqual(value(1234));
    expect(read('50%', 'en-US', 'General')).toEqual(value(0.5, '0%'));
    expect(read('50%', 'en-US', '#,##0')).toEqual(value(0.5));
  });
});

describe('percent', () => {
  test('divides by a hundred without losing digits', () => {
    expect(read('12%')).toEqual(value(0.12, '0%'));
    expect(read('7 %')).toEqual(value(0.07, '0%'));
    expect(read('-12.5%')).toEqual(value(-0.125, '0.00%'));
    expect(read('(5%)')).toEqual(value(-0.05, '0%'));
    expect(read('12,5%', 'id-ID')).toEqual(value(0.125, '0.00%'));
    expect(read('1,200%')).toEqual(value(12, '0%'));
  });

  test('a sign is not a percent', () => {
    expect(read('%5')).toEqual(value('%5'));
  });
});

describe('currency', () => {
  test.each<[string, string, number, string]>([
    ['en-US', '$5', 5, '$#,##0'],
    ['en-US', '$1,234.50', 1234.5, '$#,##0.00'],
    ['en-US', '-$5', -5, '$#,##0'],
    ['en-US', '$-5', -5, '$#,##0'],
    ['en-US', '($5.25)', -5.25, '$#,##0.00'],
    ['en-GB', '£ 10', 10, '£#,##0'],
    ['en-US', '€10', 10, '€#,##0'],
    ['en-US', '¥1,500', 1500, '¥#,##0'],
    ['id-ID', 'Rp10.000', 10000, '"Rp"#,##0'],
    ['id-ID', 'Rp 1.500,50', 1500.5, '"Rp"#,##0.00'],
    ['id-ID', 'rp. 2.000', 2000, '"Rp"#,##0'],
    ['id-ID', '-Rp5', -5, '"Rp"#,##0'],
    ['id-ID', '12,50 €', 12.5, '#,##0.00 €'],
    ['en-US', '12€', 12, '#,##0 €'],
  ])('%s %p', (locale, text, number, numFmt) => {
    expect(read(text, locale)).toEqual(value(number, numFmt));
  });

  test.each(['5$', '5Rp', '$$5', '$5%', '€5€'])('keeps %p as text', (text) => {
    expect(read(text)).toEqual(value(text));
  });
});

describe('dates', () => {
  test('are serials of the 1900 system', () => {
    expect(read('2024-03-01')).toEqual(value(45352, 'yyyy-mm-dd'));
    expect(read('1900-01-01')).toEqual(value(1, 'yyyy-mm-dd'));
    expect(read('1900-02-28')).toEqual(value(59, 'yyyy-mm-dd'));
    // Excel counts a 29 February 1900 that never was.
    expect(read('1900-02-29')).toEqual(value(60, 'yyyy-mm-dd'));
    expect(read('1900-03-01')).toEqual(value(61, 'yyyy-mm-dd'));
    expect(read('2024/3/1')).toEqual(value(45352, 'yyyy-mm-dd'));
  });

  test('follow the order of the locale', () => {
    expect(read('3/4/2024', 'en-US')).toEqual(value(serial(2024, 3, 4), 'm/d/yyyy'));
    expect(read('3/4/2024', 'en-GB')).toEqual(value(serial(2024, 4, 3), 'dd/mm/yyyy'));
    expect(read('3-4-2024', 'id-ID')).toEqual(value(serial(2024, 4, 3), 'dd/mm/yyyy'));
    expect(read('31.12.2024', 'id-ID')).toEqual(value(serial(2024, 12, 31), 'dd/mm/yyyy'));
    expect(read('12.31.2024', 'en-US')).toEqual(value(serial(2024, 12, 31), 'm/d/yyyy'));
  });

  test('read a two digit year as Excel does', () => {
    expect(read('1/2/29')).toEqual(value(serial(2029, 1, 2), 'm/d/yyyy'));
    expect(read('1/2/30')).toEqual(value(serial(1930, 1, 2), 'm/d/yyyy'));
  });

  test.each(['12 Mar 2024', '12-Mar-2024', '12 March 2024', 'March 12, 2024', 'mar 12 2024', '12 Maret 2024'])(
    'read a month name in %p',
    (text) => expect(read(text, 'id-ID')).toEqual(value(serial(2024, 3, 12), 'd-mmm-yyyy')),
  );

  test.each(['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember', 'Agu', 'Agt', 'Okt', 'Des', 'Sept'])(
    'knows %s',
    (month) => expect(read(`5 ${month} 2024`, 'id-ID').kind === 'value' && typeof (read(`5 ${month} 2024`, 'id-ID') as { value: unknown }).value).toBe('number'),
  );

  test.each(['2/30/2024', '2023-02-29', '13/13/2024', '1/2', '1/2-2024', '12 Mars 2024', '1899-12-31', '1/2/202', 'Marchand 1, 2024'])(
    'keeps %p as text',
    (text) => expect(read(text)).toEqual(value(text)),
  );
});

describe('a day and a month without a year', () => {
  const today = { year: 2025, month: 7, day: 14 };
  const readToday = (text: string, locale = 'en-US', numFmt?: string) => parseInput(text, { locale, numFmt, today });

  test.each(['12 Mar', 'Mar 12', '12 Maret', '12-Mar', 'march 12'])('%p is a date of this year, in the short format of the locale', (text) => {
    expect(readToday(text, 'id-ID')).toEqual(value(serial(2025, 3, 12), 'dd/mm/yyyy'));
    expect(readToday(text, 'en-US')).toEqual(value(serial(2025, 3, 12), 'm/d/yyyy'));
  });

  test('numbers follow the order of the locale', () => {
    for (const text of ['1/2', '1-2']) {
      expect(readToday(text, 'en-US')).toEqual(value(serial(2025, 1, 2), 'm/d/yyyy'));
      expect(readToday(text, 'en-GB')).toEqual(value(serial(2025, 2, 1), 'dd/mm/yyyy'));
      expect(readToday(text, 'id-ID')).toEqual(value(serial(2025, 2, 1), 'dd/mm/yyyy'));
    }
  });

  test('goes together with a time', () => {
    expect(readToday('12 Mar 06:00')).toEqual(value(serial(2025, 3, 12) + 0.25, 'm/d/yyyy h:mm'));
  });

  test.each(['30 Feb', '29 Feb', '2/30', '13/1', '0/1', '1.2.', '12 Mars', 'Mar', '1/2/', '1/2-', '12 Mar,'])('%p stays text', (text) => {
    expect(readToday(text)).toEqual(value(text));
  });

  test('29 February is a date in a leap year', () => {
    const leap = parseInput('29 Feb', { today: { year: 2024, month: 1, day: 1 } });
    expect(leap).toEqual(value(serial(2024, 2, 29), 'm/d/yyyy'));
  });

  test('keeps the format a cell has, and a text cell takes the text', () => {
    expect(readToday('12 Mar', 'en-US', 'd-mmm-yyyy')).toEqual(value(serial(2025, 3, 12)));
    expect(readToday('12 Mar', 'en-US', '@')).toEqual(value('12 Mar'));
  });

  test('stays text without today', () => {
    for (const text of ['12 Mar', 'Mar 12', '1/2', '1-2']) expect(read(text)).toEqual(value(text));
  });
});

describe('times', () => {
  test('are fractions of a day', () => {
    expect(read('12:00')).toEqual(value(0.5, 'h:mm'));
    expect(read('06:30:00')).toEqual(value(6.5 / 24, 'h:mm:ss'));
    expect(read('6:30 PM')).toEqual(value(18.5 / 24, 'h:mm AM/PM'));
    expect(read('12:00 am')).toEqual(value(0, 'h:mm AM/PM'));
    expect(read('3 PM')).toEqual(value(15 / 24, 'h:mm AM/PM'));
  });

  test('go together with a date', () => {
    const day = serial(2024, 3, 12);
    expect(read('2024-03-12 06:00')).toEqual(value(day + 0.25, 'yyyy-mm-dd h:mm'));
    expect(read('2024-03-12T06:00:00')).toEqual(value(day + 0.25, 'yyyy-mm-dd h:mm:ss'));
    expect(read('3/12/2024 6:00 PM')).toEqual(value(day + 0.75, 'm/d/yyyy h:mm'));
    expect(read('12 Mar 2024 12:00')).toEqual(value(day + 0.5, 'd-mmm-yyyy h:mm'));
  });

  test.each(['24:00', '12:60', '12:00:60', '13 PM', '0 AM', '1:2', '12', '12:00 xm'])('%p is no time', (text) => {
    const result = read(text);
    expect(result.kind === 'value' && result.numFmt === undefined).toBe(true);
  });
});
