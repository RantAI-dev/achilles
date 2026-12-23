import { describe, expect, it } from 'bun:test';
import { safeHref } from '../links';
import { fitted, fontStack, paragraphCss, runCss } from '../textStyle';
import { color, paragraph, paragraphStyle, runStyle } from './slideFixtures';

/** The quoted names of a font stack, with their CSS escapes undone; throws when a quote is left open. */
function quotedNames(stack: string): string[] {
  const names: string[] = [];
  let rest = stack;
  while (rest.startsWith('"')) {
    const found = /^"((?:[^"\\\n]|\\.)*)"(?:, )?/.exec(rest);
    if (!found) throw new Error(`not a CSS string: ${rest}`);
    names.push(found[1].replace(/\\(.)/g, '$1'));
    rest = rest.slice(found[0].length);
  }
  expect(rest).toBe('var(--font-sans)');
  return names;
}

describe('fontStack', () => {
  it('puts a font of the same widths after the name, then the app font', () => {
    expect(fontStack('Arial')).toBe('"Arial", "Liberation Sans", var(--font-sans)');
    expect(quotedNames(fontStack('Calibri'))).toEqual(['Calibri', 'Carlito']);
    expect(quotedNames(fontStack('cambria'))).toEqual(['cambria', 'Caladea']);
    expect(quotedNames(fontStack('Times New Roman'))).toEqual(['Times New Roman', 'Liberation Serif']);
    expect(quotedNames(fontStack('Courier New'))).toEqual(['Courier New', 'Liberation Mono']);
    expect(quotedNames(fontStack('Liberation Sans'))).toEqual(['Liberation Sans', 'Arial']);
    expect(quotedNames(fontStack('Garamond'))).toEqual(['Garamond']);
  });

  it('keeps a hostile name inside its quotes', () => {
    for (const name of ['a"; color: red; x: "', 'back\\slash', 'ends with \\', '\\"; }', 'two\nlines']) {
      expect(quotedNames(fontStack(name))).toEqual([name.replace('\n', ' ')]);
    }
    expect(fontStack('')).toBe('var(--font-sans)');
  });
});

describe('paragraphCss and runCss', () => {
  it('turns a paragraph style into block styles', () => {
    const css = paragraphCss(
      paragraphStyle({ align: 'center', indent: 95_250, lineSpacing: 150_000, spaceBefore: 19_050, spaceAfter: 28_575 }),
    );
    expect(css.textAlign).toBe('center');
    expect(css.paddingLeft).toBe(10);
    expect(css.paddingTop).toBe(2);
    expect(css.paddingBottom).toBe(3);
    expect(css.lineHeight).toBe(1.8);
    expect(css.whiteSpace).toBe('pre-wrap');
    expect(css.overflowWrap).toBe('break-word');
    expect(paragraphCss(paragraphStyle()).lineHeight).toBe(1.2);
  });

  it('turns a run style into text styles', () => {
    expect(runCss(runStyle()).fontSize).toBe(24);
    const css = runCss(runStyle({ bold: true, italic: true, underline: true, strike: true, color: color('#102030', 50_000) }));
    expect(css.fontWeight).toBe(700);
    expect(css.fontStyle).toBe('italic');
    expect(css.textDecorationLine).toBe('underline line-through');
    expect(css.color).toBe('rgba(16, 32, 48, 0.5)');
    expect(runCss(runStyle()).textDecorationLine).toBe('none');
  });

  it('shrinks sizes and line spacing by a fit', () => {
    const small = fitted(paragraph('Fit me'), [50_000, 20_000]);
    expect(small.base.size).toBe(900);
    expect(small.runs[0].type === 'text' && small.runs[0].style.size).toBe(900);
    expect(small.style.lineSpacing).toBe(80_000);
    const same = paragraph('As is');
    expect(fitted(same, 'none') === same).toBe(true);
    expect(fitted(same, 'grow') === same).toBe(true);
  });
});

describe('safeHref', () => {
  it('keeps web, mail and phone addresses only', () => {
    expect(safeHref('https://rantai.dev/plan')).toBe('https://rantai.dev/plan');
    expect(safeHref('HTTP://rantai.dev')).toBe('http://rantai.dev/');
    expect(safeHref('mailto:ops@rantai.dev')).toBe('mailto:ops@rantai.dev');
    expect(safeHref('tel:+6221555')).toBe('tel:+6221555');
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x', 'rantai.dev', 'drive', '']) {
      expect(safeHref(bad) === null).toBe(true);
    }
  });

  it('keeps an address on the same origin that begins with one slash', () => {
    expect(safeHref('/drive')).toBe('/drive');
    expect(safeHref('/')).toBe('/');
    expect(safeHref('/docs/plan?view=2#intro')).toBe('/docs/plan?view=2#intro');
  });

  it('refuses a bare fragment and anything that would leave the origin', () => {
    const away = ['#intro', '//evil.example', '/\\evil.example', '\\\\evil.example', ' //evil.example', '/\t/evil.example', '/\n\\evil.example', '/.//evil.example', '/a/..//evil.example'];
    for (const bad of away) expect([bad, safeHref(bad)]).toEqual([bad, null]);
  });
});
