// A text body as stored, and the rules that give it its styles (R5, R10).
import * as Y from 'yjs';
import type { Link, Paragraph, Run, RunStyle } from '../deck';
import { resolveColor, type Palette } from './color';
import type { TextRules } from './deckModel';
import { TEXT } from './defaults';
import type { Fonts } from './keyValues';
import { formatNumber, numberParagraphs } from './numbering';
import { color, fontSize, link, PARAGRAPH_RULES, type LevelStyle, type LinkValue, type Numbering, type ParagraphProps } from './styleValues';
import { font, only, whole } from './values';

export type RawItem = { text: string; marks: Readonly<Record<string, unknown>> } | { el: 'hardBreak' | 'slideNumber' };
export interface RawParagraph { attrs: Readonly<Record<string, unknown>>; items: readonly RawItem[] }

/** The paragraphs of a body, at least one. */
export function readBody(body: Y.XmlFragment | null): RawParagraph[] {
  const out = (body?.toArray() ?? []).flatMap((node) => {
    if (!(node instanceof Y.XmlElement) || node.nodeName !== 'paragraph') return [];
    const items: RawItem[] = [];
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) {
        for (const { insert, attributes } of child.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
          if (typeof insert === 'string' && insert !== '') items.push({ text: insert, marks: attributes ?? {} });
        }
      } else if (child instanceof Y.XmlElement && (child.nodeName === 'hardBreak' || child.nodeName === 'slideNumber')) {
        items.push({ el: child.nodeName });
      }
    }
    return [{ attrs: node.getAttributes() as Record<string, unknown>, items }];
  });
  return out.length > 0 ? out : [{ attrs: {}, items: [] }];
}

/** What a stored body counts against its limit of units: its text, and one for each break, slide number and empty text node. */
export function bodyUnits(body: Y.XmlFragment | null): number {
  let units = 0;
  for (const node of body?.toArray() ?? []) {
    if (!(node instanceof Y.XmlElement)) continue;
    for (const child of node.toArray()) units += child instanceof Y.XmlText ? Math.max(child.length, 1) : 1;
  }
  return units;
}

/** One paragraph at most and nothing in it (R7): a break or a slide number is something. */
export const isBlank = (paragraphs: readonly RawParagraph[]): boolean => paragraphs.length <= 1 && paragraphs.every(({ items }) => items.length === 0);

/** What the theme of a shown page gives its text. */
export interface Theme {
  palette: Palette;
  fonts: Fonts;
  titleStyle: readonly LevelStyle[] | null;
  bodyStyle: readonly LevelStyle[] | null;
  otherStyle: readonly LevelStyle[] | null;
}

const realFont = (name: string, fonts: Fonts) => (name === '+major' ? fonts.major : name === '+minor' ? fonts.minor : name);

/** A mark that turns a property on or, with `off`, off; anything else leaves it. */
function toggled(mark: unknown, before: boolean): boolean {
  const map = only(mark, ['off']);
  if (!map) return before;
  if (map.off === undefined || map.off === false) return true;
  return map.off === true ? false : before;
}

function styled(base: RunStyle, marks: Readonly<Record<string, unknown>>, theme: Theme): RunStyle {
  const value = (name: string) => only(marks[name], ['value'])?.value;
  const family = font(value('font'));
  const paint = color(value('color'));
  return {
    size: fontSize(value('size')) ?? base.size,
    font: family === null ? base.font : realFont(family, theme.fonts),
    color: paint ? resolveColor(paint, theme.palette) : base.color,
    bold: toggled(marks.bold, base.bold),
    italic: toggled(marks.italic, base.italic),
    underline: toggled(marks.underline, base.underline),
    strike: toggled(marks.strike, base.strike),
  };
}

/** `levels` are the level styles that apply, the nearest first. */
export function makeRules(levels: readonly (readonly LevelStyle[] | null | undefined)[], theme: Theme, size: number = TEXT.size): TextRules {
  const paragraph: TextRules['paragraph'] = (attrs) => {
    const level = whole(attrs.level, 0, 8) ?? 0;
    const styles = levels.flatMap((list) => (list ? [list[Math.min(level, list.length - 1)]] : []));
    const inherited = <K extends keyof LevelStyle>(key: K): LevelStyle[K] => styles.find((style) => style[key] !== undefined)?.[key];
    const property = <K extends keyof ParagraphProps>(key: K) =>
      (PARAGRAPH_RULES[key](attrs[key]) ?? inherited(key)) as ParagraphProps[K];
    return {
      style: {
        align: property('align') ?? TEXT.align,
        level,
        indent: property('indent') ?? 0,
        hanging: property('hanging') ?? 0,
        lineSpacing: property('lineSpacing') ?? TEXT.lineSpacing,
        spaceBefore: property('spaceBefore') ?? 0,
        spaceAfter: property('spaceAfter') ?? 0,
      },
      list: property('list') ?? TEXT.list,
      bullet: property('bullet') ?? TEXT.bullet,
      numbering: property('numbering') ?? TEXT.numbering,
      start: whole(attrs.start, 1, 32_767) ?? 1,
      base: {
        size: inherited('size') ?? size,
        font: realFont(inherited('font') ?? TEXT.font, theme.fonts),
        color: resolveColor(inherited('color') ?? TEXT.color, theme.palette),
        bold: inherited('bold') ?? false,
        italic: inherited('italic') ?? false,
        underline: inherited('underline') ?? false,
        strike: inherited('strike') ?? false,
      },
    };
  };
  return { paragraph, run: (attrs, marks) => styled(paragraph(attrs).base, marks, theme) };
}

const sameStyle = (a: RunStyle, b: RunStyle) =>
  a.size === b.size && a.font === b.font && a.color.hex === b.color.hex && a.color.alpha === b.color.alpha &&
  a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.strike === b.strike;

export function resolveParagraphs(
  raw: readonly RawParagraph[],
  rules: TextRules,
  theme: Theme,
  linkOf: (value: LinkValue | null) => Link | null,
): Paragraph[] {
  const found = raw.map(({ attrs }) => rules.paragraph(attrs));
  const numbers = numberParagraphs(
    found.map(({ style, list, numbering, start }) => ({ level: style.level, list, numbering: numbering as Numbering, start })),
  );
  return found.map(({ style, list, bullet, numbering, base }, at) => {
    const runs: Run[] = [];
    for (const item of raw[at].items) {
      if ('el' in item) {
        runs.push(item.el === 'hardBreak' ? { type: 'break' } : { type: 'slideNumber', style: base, link: null });
        continue;
      }
      const look = styled(base, item.marks, theme);
      const to = linkOf(link(item.marks.link));
      // Runs that look alike are one, however the document came to hold them.
      const last = runs[runs.length - 1];
      if (last?.type === 'text' && sameStyle(last.style, look) && JSON.stringify(last.link) === JSON.stringify(to)) {
        runs[runs.length - 1] = { ...last, text: last.text + item.text };
      } else runs.push({ type: 'text', text: item.text, style: look, link: to });
    }
    const number = numbers[at];
    const sign = list === 'bullet' ? bullet : number === null ? null : formatNumber(number, numbering as Numbering);
    return { style, sign, base, runs };
  });
}
