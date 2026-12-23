import { describe, expect, test } from 'bun:test';
import { dateCode, fewerDecimals, kindOf, moreDecimals, toolbarFormats } from '../numberFormats';

describe('the toolbar formats', () => {
  test('has a code for each entry, in the locale', () => {
    expect(toolbarFormats('en-US')).toEqual({
      general: 'general',
      number: '#,##0.00',
      percent: '0.00%',
      usd: '$#,##0.00',
      eur: '€#,##0.00',
      gbp: '£#,##0.00',
      jpy: '¥#,##0',
      idr: '"Rp"#,##0',
      date: 'm/d/yyyy',
      time: 'h:mm:ss',
      datetime: 'm/d/yyyy h:mm:ss',
      text: '@',
    });
    expect(toolbarFormats('en-GB').date).toBe('dd/mm/yyyy');
    expect(toolbarFormats('id-ID').datetime).toBe('dd/mm/yyyy h:mm:ss');
  });

  test('reads an unknown or missing locale as en-US', () => {
    expect(dateCode('de-DE')).toBe('m/d/yyyy');
    expect(dateCode(undefined)).toBe('m/d/yyyy');
  });

  test('every code has the kind its name says', () => {
    const codes = toolbarFormats('id-ID');
    expect(kindOf(codes.general)).toBe('general');
    expect(kindOf(codes.number)).toBe('number');
    expect(kindOf(codes.percent)).toBe('percent');
    for (const code of [codes.usd, codes.eur, codes.gbp, codes.jpy, codes.idr]) expect(kindOf(code)).toBe('currency');
    expect(kindOf(codes.date)).toBe('date');
    expect(kindOf(codes.time)).toBe('time');
    expect(kindOf(codes.datetime)).toBe('datetime');
    expect(kindOf(codes.text)).toBe('text');
  });
});

describe('kindOf on codes from an imported file', () => {
  const cases: [string | undefined, string][] = [
    [undefined, 'general'],
    ['', 'general'],
    ['General', 'general'],
    ['0', 'number'],
    ['#,##0.00;[Red]-#,##0.00', 'number'],
    ['0.00E+00', 'number'],
    ['# ?/?', 'number'],
    ['0 "days"', 'number'],
    ['#,##0 kg', 'number'],
    ['[$€-407] #,##0.00', 'currency'],
    ['#,##0.00 [$€-1]', 'currency'],
    ['_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)', 'currency'],
    ['[$Rp-421]#,##0', 'currency'],
    ['0%', 'percent'],
    ['mm-dd-yy', 'date'],
    ['d-mmm-yy', 'date'],
    ['mmm-yy', 'date'],
    ['yyyy\\-mm\\-dd', 'date'],
    ['[$-409]mmmm d, yyyy', 'date'],
    ['[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy', 'date'],
    ['h:mm AM/PM', 'time'],
    ['mm:ss.0', 'time'],
    ['[h]:mm:ss', 'time'],
    ['m/d/yy h:mm', 'datetime'],
    ['@', 'text'],
  ];
  test.each(cases)('%p is %s', (code, kind) => {
    expect(kindOf(code)).toBe(kind as ReturnType<typeof kindOf>);
  });
});

describe('more and fewer decimals', () => {
  const cases: [string, string, string][] = [
    // code, more, fewer
    ['general', '0.0', '0'],
    ['0', '0.0', '0'],
    ['0.0', '0.00', '0'],
    ['#,##0.00', '#,##0.000', '#,##0.0'],
    ['#,##0', '#,##0.0', '#,##0'],
    ['0%', '0.0%', '0%'],
    ['0.00%', '0.000%', '0.0%'],
    ['$#,##0.00', '$#,##0.000', '$#,##0.0'],
    ['"Rp"#,##0', '"Rp"#,##0.0', '"Rp"#,##0'],
    ['#,##0.00 €', '#,##0.000 €', '#,##0.0 €'],
    ['0.00E+00', '0.000E+00', '0.0E+00'],
    ['#,##0.00;[Red]-#,##0.00', '#,##0.000;[Red]-#,##0.000', '#,##0.0;[Red]-#,##0.0'],
    ['0.0 "v1.0"', '0.00 "v1.0"', '0 "v1.0"'],
  ];
  test.each(cases)('%s', (code, more, fewer) => {
    expect(moreDecimals(code)).toBe(more);
    expect(fewerDecimals(code)).toBe(fewer);
  });

  test.each(['m/d/yyyy', 'h:mm:ss', '@', '# ?/?'])('leaves %s as it is', (code) => {
    expect(moreDecimals(code)).toBe(code);
    expect(fewerDecimals(code)).toBe(code);
  });

  test('stops at thirty decimals', () => {
    const full = `0.${'0'.repeat(30)}`;
    expect(moreDecimals(full)).toBe(full);
  });
});
