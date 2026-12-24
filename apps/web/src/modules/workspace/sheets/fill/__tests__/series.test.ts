import { describe, expect, test } from 'bun:test';
import { dateToSerial, serialToDate } from '../../calc/serialDate';
import { seriesOf, type SeriesMode, type SourceCell } from '../series';

const DATE = 'm/d/yyyy';
type Given = SourceCell['stored'] | SourceCell;

const cellOf = (given: Given): SourceCell => (typeof given === 'object' && !('f' in given) ? given : { stored: given });
const day = (year: number, month: number, date: number): SourceCell => ({ stored: dateToSerial(year, month, date)!, numFmt: DATE });
const text = (serial: unknown) => {
  const { year, month, day: date } = serialToDate(serial as number);
  return `${year}-${month}-${date}`;
};

/** What stands at `count` places after the source, or before it with the nearest first. */
function filled(source: Given[], count: number, way: 'on' | 'back' = 'on', mode: SeriesMode = 'series', locale = 'en-US') {
  const cells = source.map(cellOf);
  const at = seriesOf(cells, { locale, mode });
  return Array.from({ length: count }, (_, i) => {
    const { from, value } = at(way === 'on' ? cells.length + i : -1 - i);
    return value === undefined ? cells[from].stored : value;
  });
}

type Row = [name: string, source: Given[], on: unknown[], back: unknown[]];

const table = (rows: Row[], mode: SeriesMode = 'series', locale = 'en-US') =>
  test.each(rows)('%s', (_name, source, on, back) => {
    expect([filled(source, on.length, 'on', mode, locale), filled(source, back.length, 'back', mode, locale)]).toEqual([on, back]);
  });

describe('one value is repeated', () => {
  table([
    ['a number', [5], [5, 5], [5, 5]],
    ['a text', ['apple'], ['apple', 'apple'], ['apple']],
    ['a boolean', [true], [true, true], [true]],
    ['an empty cell', [undefined], [undefined, undefined], [undefined]],
    ['a formula', ['=1+1'], ['=1+1'], ['=1+1']],
    ['an array formula', [{ f: '=1', to: 'a:b' }], [{ f: '=1', to: 'a:b' }], []],
    ['booleans', [true, false], [true, false, true], [false, true]],
    ['texts', ['a', 'b'], ['a', 'b', 'a'], ['b', 'a', 'b']],
  ]);
});

describe('with Ctrl one number counts up and one date does not', () => {
  table(
    [
      ['a number', [5], [6, 7, 8], [4, 3, 2]],
      ['a decimal', [1.5], [2.5, 3.5], [0.5, -0.5]],
      ['a text stays', ['apple'], ['apple'], ['apple']],
      ['a boolean stays', [false], [false], [false]],
      ['two numbers go on as without it', [1, 3], [5, 7], [-1]],
    ],
    'count',
  );

  test('one date is copied', () => {
    expect(filled([day(2026, 12, 31)], 2, 'on', 'count').map(text)).toEqual(['2026-12-31', '2026-12-31']);
    expect(filled([day(2026, 3, 1)], 1, 'back', 'count').map(text)).toEqual(['2026-3-1']);
  });
});

describe('numbers go on as a line', () => {
  table([
    ['by one', [1, 2, 3], [4, 5, 6], [0, -1, -2]],
    ['by two', [2, 4], [6, 8], [0, -2]],
    ['downwards', [10, 8], [6, 4], [12, 14]],
    ['not moving', [7, 7], [7, 7], [7]],
    // 0.1 + 2 * 0.1 is not 0.3 as a double.
    ['tenths', [0.1, 0.2], [0.3, 0.4, 0.5, 0.6, 0.7], [0, -0.1, -0.2]],
    ['tenths, three of them', [0.1, 0.2, 0.3], [0.4, 0.5], [0]],
    ['hundredths', [1.01, 1.02], [1.03, 1.04], [1]],
    ['mixed decimals', [1, 1.25], [1.5, 1.75, 2], [0.75]],
    ['very large ones', [9_000_000_000_000, 9_000_000_000_001], [9_000_000_000_002], [8_999_999_999_999]],
    ['very small ones', [1e-30, 2e-30], [3e-30, 4e-30], [0]],
  ]);

  test('an uneven one follows the straight line that fits best', () => {
    const [fourth, fifth] = filled([1, 2, 4], 2) as number[];
    expect(fourth).toBeCloseTo(5 + 1 / 3, 10);
    expect(fifth).toBeCloseTo(6 + 5 / 6, 10);
    expect(filled([1, 2, 4], 1, 'back')[0] as number).toBeCloseTo(-2 / 3, 10);
  });

  test('far from the source a step is as exact as next to it', () => {
    const at = seriesOf([{ stored: 0.1 }, { stored: 0.2 }], { mode: 'series' });
    expect(at(999_999).value).toBe(100_000);
    expect(at(-1_000_000).value).toBe(-99_999.9);
    expect(seriesOf([{ stored: 1 }, { stored: 2 }], { mode: 'series' })(199_999).value).toBe(200_000);
  });

  test('a number past what a cell holds is left as the source', () => {
    expect(filled([1e308, 1.7e308], 1)).toEqual([1e308]);
  });

  test('percent and money are numbers', () => {
    expect(filled([{ stored: 0.1, numFmt: '0%' }, { stored: 0.2, numFmt: '0%' }], 1)).toEqual([0.3]);
    expect(filled([{ stored: 5, numFmt: '$#,##0.00' }, { stored: 10, numFmt: '$#,##0.00' }], 1)).toEqual([15]);
  });
});

describe('dates', () => {
  const rows: [string, SourceCell[], string[], string[]][] = [
    ['by days', [day(2026, 12, 30), day(2026, 12, 31)], ['2027-1-1', '2027-1-2'], ['2026-12-29']],
    ['by weeks', [day(2026, 1, 5), day(2026, 1, 12)], ['2026-1-19', '2026-1-26'], ['2025-12-29']],
    ['by months', [day(2026, 1, 15), day(2026, 2, 15)], ['2026-3-15', '2026-4-15'], ['2025-12-15']],
    ['by quarters', [day(2026, 1, 1), day(2026, 4, 1)], ['2026-7-1', '2026-10-1', '2027-1-1'], ['2025-10-1']],
    ['by years', [day(2024, 3, 1), day(2025, 3, 1)], ['2026-3-1', '2027-3-1'], ['2023-3-1']],
    ['month ends', [day(2026, 1, 31), day(2026, 2, 28), day(2026, 3, 31)], ['2026-4-30', '2026-5-31', '2026-6-30'], ['2025-12-31']],
    ['month ends from two', [day(2026, 1, 31), day(2026, 2, 28)], ['2026-3-31', '2026-4-30'], ['2025-12-31']],
    ['a leap February', [day(2028, 1, 31), day(2028, 2, 29)], ['2028-3-31'], ['2027-12-31']],
    ['the 30th through February', [day(2026, 1, 30), day(2026, 2, 28)], ['2026-3-30', '2026-4-30'], ['2025-12-30']],
    ['downwards by months', [day(2026, 3, 1), day(2026, 2, 1)], ['2026-1-1', '2025-12-1'], ['2026-4-1']],
  ];
  test.each(rows)('%s', (_name, source, on, back) => {
    expect([filled(source, on.length).map(text), filled(source, back.length, 'back').map(text)]).toEqual([on, back]);
  });

  test('one date goes on by a day, also with a time of day', () => {
    expect(filled([day(2026, 12, 31)], 2).map(text)).toEqual(['2027-1-1', '2027-1-2']);
    expect(filled([day(2026, 3, 1)], 1, 'back').map(text)).toEqual(['2026-2-28']);
    const noon = dateToSerial(2026, 3, 1)! + 0.5;
    expect(filled([{ stored: noon, numFmt: 'm/d/yyyy h:mm' }], 1)).toEqual([noon + 1]);
    expect(filled([day(2026, 3, 1)], 1, 'on', 'copy').map(text)).toEqual(['2026-3-1']);
  });

  test('uneven days give whole days', () => {
    const [next] = filled([day(2026, 1, 1), day(2026, 1, 2), day(2026, 1, 4)], 1);
    expect(text(next)).toBe('2026-1-5');
    expect(Number.isInteger(next)).toBe(true);
  });

  test('past the last date the source is repeated', () => {
    const last = dateToSerial(9999, 12, 31)!;
    expect(filled([day(9999, 12, 30), day(9999, 12, 31)], 2)).toEqual([last - 1, last]);
    expect(seriesOf([day(9999, 12, 31)], { mode: 'series' })(1)).toEqual({ from: 0 });
  });

  test('one time counts by the hour, two go on as a line', () => {
    const time = (stored: number): SourceCell => ({ stored, numFmt: 'h:mm' });
    expect(seriesOf([time(0.5)], { mode: 'count' })(2).value).toBeCloseTo(14 / 24, 12);
    expect(seriesOf([time(0.5)], { mode: 'series' })(1)).toEqual({ from: 0 });
    expect(filled([time(0.25), time(0.5)], 1)).toEqual([0.75]);
  });

  test('a time of day goes with its months', () => {
    const noon = (month: number) => ({ stored: dateToSerial(2026, month, 1)! + 0.5, numFmt: 'm/d/yyyy h:mm' });
    expect(filled([noon(1), noon(2)], 1)).toEqual([dateToSerial(2026, 3, 1)! + 0.5]);
  });

  test('a date and a number are runs of their own', () => {
    expect(filled([day(2026, 1, 1), 5], 4)).toEqual([dateToSerial(2026, 1, 2)!, 5, dateToSerial(2026, 1, 3)!, 5]);
  });
});

describe('texts that end in a number', () => {
  table([
    ['one counts up by 1', ['Week 1'], ['Week 2', 'Week 3'], ['Week 0', 'Week -1']],
    ['leading zeros stay', ['Item 09'], ['Item 10', 'Item 11'], ['Item 08', 'Item 07']],
    ['also beside one without', ['Item 09', 'Item 10'], ['Item 11'], ['Item 08']],
    ['digits alone', ['007'], ['008', '009'], ['006']],
    ['64 digits', [`A${'1'.repeat(64)}`], [`A${'1'.repeat(63)}2`], [`A${'1'.repeat(63)}0`]],
    ['more than 64 digits', [`A${'1'.repeat(65)}`], [`A${'1'.repeat(65)}`], [`A${'1'.repeat(65)}`]],
    ['two give the step', ['Week 1', 'Week 3'], ['Week 5', 'Week 7'], ['Week -1']],
    ['an uneven three repeat', ['n1', 'n2', 'n4'], ['n1', 'n2'], ['n4', 'n2']],
    ['longer than a double holds', ['ID 9007199254740993'], ['ID 9007199254740994'], ['ID 9007199254740992']],
    ['a quarter', ['Q4'], ['Q1', 'Q2'], ['Q3', 'Q2']],
    ['quarters', ['Q3', 'Q4'], ['Q1', 'Q2', 'Q3'], ['Q2', 'Q1', 'Q4']],
    ['every other quarter', ['q1', 'q3'], ['q1', 'q3'], ['q3']],
    ['not only quarters', ['Q4', 'Q5'], ['Q6', 'Q7'], ['Q3']],
    ['a literal that reads as a formula', ["'=x1"], ["'=x2"], ["'=x0"]],
    ['different words are runs of their own', ['Week 1', 'Item 5'], ['Week 2', 'Item 6', 'Week 3', 'Item 7'], ['Item 4', 'Week 0']],
  ]);
});

describe('names of days and months', () => {
  table([
    ['a day', ['Mon'], ['Tue', 'Wed'], ['Sun', 'Sat']],
    ['a long day', ['Friday'], ['Saturday', 'Sunday', 'Monday'], ['Thursday']],
    ['upper case', ['MONDAY'], ['TUESDAY'], ['SUNDAY']],
    ['lower case', ['sun'], ['mon'], ['sat']],
    ['every other day', ['Mon', 'Wed'], ['Fri', 'Sun', 'Tue'], ['Sat']],
    ['a month', ['Nov'], ['Dec', 'Jan'], ['Oct']],
    ['quarter months', ['January', 'April'], ['July', 'October', 'January'], ['October']],
    ['May alone is long', ['May'], ['June'], ['April']],
    ['May among short ones', ['Apr', 'May'], ['Jun', 'Jul'], ['Mar']],
    ['days that are uneven repeat', ['Mon', 'Tue', 'Fri'], ['Mon', 'Tue', 'Fri'], ['Fri']],
    ['Indonesian in an English workbook repeats', ['Senin'], ['Senin'], ['Senin']],
  ]);

  describe('in the language of the workbook', () => {
    table(
      [
        ['a day', ['Senin'], ['Selasa', 'Rabu'], ['Minggu']],
        ['a short day', ['Jum'], ['Sab', 'Min', 'Sen'], ['Kam']],
        ['a month', ['AGUSTUS'], ['SEPTEMBER'], ['JULI']],
        ['a short month', ['Apr'], ['Mei', 'Jun'], ['Mar']],
        ['English still', ['Monday'], ['Tuesday'], ['Sunday']],
      ],
      'series',
      'id-ID',
    );
  });
});

describe('mixtures', () => {
  table([
    ['each run goes on by itself', [1, 2, 'a'], [3, 4, 'a', 5, 6, 'a'], ['a', 0, -1, 'a', -2]],
    ['one number in a mixture repeats', [1, 'a'], [1, 'a', 1], ['a', 1]],
    ['an empty cell parts two runs', [1, undefined, 2], [1, undefined, 2], [2, undefined, 1]],
    ['a formula between numbers', [1, 2, '=1', 10, 20], [3, 4, '=1', 30, 40], [0, -10, '=1']],
    ['names and numbers', ['Mon', 1], ['Tue', 1, 'Wed', 1], [1, 'Sun']],
  ]);
});

describe('copying', () => {
  table(
    [
      ['numbers', [1, 2], [1, 2, 1], [2, 1]],
      ['a numbered text', ['Week 1'], ['Week 1'], ['Week 1']],
      ['a day', ['Mon'], ['Mon'], ['Mon']],
    ],
    'copy',
  );
});

test('each place says which source cell it comes from', () => {
  const at = seriesOf([{ stored: 1 }, { stored: 'a' }, { stored: 3 }], { mode: 'series' });
  expect([3, 4, 5, 6, -1, -2, -3, -4].map((place) => at(place).from)).toEqual([0, 1, 2, 0, 2, 1, 0, 2]);
});
