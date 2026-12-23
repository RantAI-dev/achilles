import { describe, expect, it } from 'bun:test';
import { storedColor } from '../color';
import { readDeclarations, readStyleSheet, unquote } from '../css';
import { styleFromCss } from '../styles';
import type { SheetStyle } from '../types';

const style = (css: string, normalWraps = false): SheetStyle | undefined =>
  styleFromCss(readDeclarations(css), { normalWraps });

describe('storedColor', () => {
  it('turns any CSS notation into #RRGGBB', () => {
    const same = [
      '#f00', '#F00F', '#ff0000', '#FF0000FF', 'red', ' RED ', 'rgb(255, 0, 0)', 'rgb(255 0 0)', 'rgb(100%, 0%, 0%)',
      'rgba(255,0,0,1)', 'hsl(0, 100%, 50%)', 'hsl(1turn 100% 50%)', 'hwb(0 0% 0%)', 'color(srgb 1 0 0)',
      'color(srgb-linear 1 0 0)', 'color(display-p3 1 0 0)', 'oklch(0.627955 0.257683 29.2339)',
      'oklab(0.627955 0.224863 0.125846)', 'lab(54.29% 80.8 69.89)', 'lch(54.29% 106.84 40.85)',
    ];
    for (const written of same) expect([written, storedColor(written)]).toEqual([written, '#FF0000']);
    expect(storedColor('rebeccapurple')).toBe('#663399');
    expect(storedColor('hsl(120 100% 25%)')).toBe('#008000');
  });

  it('mixes a half transparent colour with white', () => {
    expect(storedColor('rgba(0, 0, 0, 0.5)')).toBe('#808080');
    expect(storedColor('rgb(255 0 0 / 20%)')).toBe('#FFCCCC');
    expect(storedColor('#00000080')).toBe('#7F7F7F');
  });

  it('gives nothing for no colour and for text that is none', () => {
    const none = [
      'transparent', 'windowtext', 'rgba(1,2,3,0)', 'none', 'inherit', 'auto', '', 'url(x)', 'var(--x)', 'red;x',
      'rgb(1,2)', 'rgb(a,b,c)', '#12', '#gggggg', 'expression(alert(1))', 'constructor', '__proto__',
      `rgb(${'1'.repeat(5000)})`,
    ];
    for (const written of none) expect([written, storedColor(written)]).toEqual([written, undefined]);
  });
});

describe('styleFromCss', () => {
  it('keeps what a sheet style can hold', () => {
    expect(style(
      'font-family: "Times New Roman", serif; font-size: 16px; font-weight: 700; font-style: italic;'
      + 'text-decoration: underline line-through; color: rgb(17, 34, 51); background: #ff0 none; text-align: center;'
      + 'vertical-align: middle; white-space: pre-wrap; position: absolute',
    )).toEqual({
      font: 'Times New Roman', size: 12, bold: true, italic: true, underline: true, strike: true,
      color: '#112233', fill: '#FFFF00', align: 'center', vAlign: 'middle', wrap: true,
    });
  });

  it('leaves out what applications write on every cell', () => {
    expect(style(
      'color: black; background-color: white; font-weight: 400; font-style: normal; text-decoration: none;'
      + 'text-align: general; vertical-align: bottom; border: none; white-space: nowrap; mso-number-format: General',
    )).toBeUndefined();
    expect(style('color: #000000; background: rgb(255,255,255)')).toBeUndefined();
  });

  it('gives sizes in points within 1 to 409', () => {
    const sizes: [string, number | undefined][] = [
      ['11.0pt', 11], ['13px', 9.75], ['1in', 72], ['2em', 24], ['x-large', 18], ['9999pt', 409], ['0.2pt', 1],
      ['0pt', undefined], ['-3px', undefined], ['120%', undefined], ['big', undefined],
    ];
    for (const [written, size] of sizes) expect([written, style(`font-size:${written}`)?.size]).toEqual([written, size]);
  });

  it('takes the first font name that fits', () => {
    expect(style("font-family: 'O\\'Brien Sans', serif")?.font).toBe("O'Brien Sans");
    expect(style('font-family: -apple-system, system-ui, Inter, sans-serif')?.font).toBe('Inter');
    expect(style(`font-family: "${'a'.repeat(65)}", Arial`)?.font).toBe('Arial');
    expect(style('font-family: sans-serif')).toBeUndefined();
  });

  it('turns borders into the six styles', () => {
    expect(style('border-top: .5pt solid windowtext; border-right: 1.0pt solid red; border-bottom: 1.5pt solid; border-left: 2.0pt double blue')?.border)
      .toEqual({ top: { style: 'thin' }, right: { style: 'medium', color: '#FF0000' }, bottom: { style: 'thick' }, left: { style: 'double', color: '#0000FF' } });
    expect(style('border: 2px dashed #123456')?.border).toEqual({
      top: { style: 'dashed', color: '#123456' }, right: { style: 'dashed', color: '#123456' },
      bottom: { style: 'dashed', color: '#123456' }, left: { style: 'dashed', color: '#123456' },
    });
    expect(style('border-style: solid none dotted; border-width: 1px 0 thick')?.border)
      .toEqual({ top: { style: 'thin' }, bottom: { style: 'dotted' } });
    expect(style('border: 2px solid red; border-top: none; border-left-width: 0; border-bottom-style: hidden; border-right: 0')).toBeUndefined();
    expect(style('border-top: .5pt hairline black; border-left: 1.5pt dot-dash')?.border)
      .toEqual({ top: { style: 'dotted', color: '#000000' }, left: { style: 'dashed' } });
  });

  it('takes a carriage return and a form feed as space between words', () => {
    expect(style('border-top:1px\r\nsolid\fred; text-decoration:underline\nline-through')).toEqual({
      underline: true, strike: true, border: { top: { style: 'thin', color: '#FF0000' } },
    });
  });

  it('reads half a surrogate pair as U+FFFD', () => {
    expect(unquote('"a\\d800z\\DFFF"')).toBe('a\ufffdz\ufffd');
    expect(unquote('\\1F600')).toBe('\u{1F600}');
  });

  it('reads an Excel number format', () => {
    const formats: [string, string | undefined][] = [
      ['"\\#\\,\\#\\#0\\.00"', '#,##0.00'], ['"\\@"', '@'], ['\\@', '@'], ['0%', '0%'], ['"d\\/m\\/yy"', 'd/m/yy'],
      ['"\\0022$\\0022\\#\\,\\#\\#0"', '"$"#,##0'], ['"0\\\\ \\;x"', '0\\ ;x'], ['Fixed', '0.00'], ['Percent', '0.00%'],
      ['"Short Date"', 'm/d/yyyy'], ['General', undefined], [`"${'0'.repeat(256)}"`, undefined],
    ];
    for (const [written, numFmt] of formats) {
      expect([written, style(`mso-number-format:${written};color:red`)?.numFmt]).toEqual([written, numFmt]);
    }
  });

  it('wraps on break-word, and on white-space normal only where that is said', () => {
    expect(style('overflow-wrap: break-word')?.wrap).toBe(true);
    expect(style('white-space: normal')).toBeUndefined();
    expect(style('white-space: normal', true)?.wrap).toBe(true);
    expect(style('white-space: nowrap; word-wrap: break-word', true)).toBeUndefined();
  });
});

describe('readStyleSheet', () => {
  it('starts no comment inside a quoted value', () => {
    const sheet = readStyleSheet('.a {font-family:"x/*y"} .b {color:red} /* it\'s */ .c {color:lime}');
    expect([...sheet.classes.keys()]).toEqual(['a', 'b', 'c']);
    expect(sheet.classes.get('a')?.get('font-family')).toBe('"x/*y"');
  });

  it('reads the td rule and the classes, past comments and at-rules', () => {
    const sheet = readStyleSheet(`<!-- /* c { */ @font-face {font-family:x;} @media print { .a {color:blue} }
      td {color:red; font-size:11pt} .a, td.b {font-weight:700} .a {font-style:italic} p .c {color:green}
      .q {mso-number-format:"\\}"; color:lime} -->`);
    expect(Object.fromEntries(sheet.cell)).toEqual({ color: 'red', 'font-size': '11pt' });
    expect([...sheet.classes.keys()]).toEqual(['a', 'b', 'q']);
    expect(Object.fromEntries(sheet.classes.get('a') ?? [])).toEqual({ 'font-weight': '700', 'font-style': 'italic' });
    expect(sheet.classes.get('q')?.get('color')).toBe('lime');
  });
});
