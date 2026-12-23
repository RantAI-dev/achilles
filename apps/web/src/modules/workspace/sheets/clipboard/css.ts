import { isColor } from './color';

/** Longhand property to value. Only properties that decide a sheet style or what is shown are kept. */
export type Declarations = Map<string, string>;

const MAX_VALUE = 2_048;
const SIDES = ['top', 'right', 'bottom', 'left'] as const;
const BORDER_PARTS = ['style', 'width', 'color'] as const;
const LINE_STYLES = new Set([
  'none', 'hidden', 'solid', 'double', 'dotted', 'dashed', 'groove', 'ridge', 'inset', 'outset',
  // Written by Excel.
  'hairline', 'dot-dash', 'dot-dot-dash',
]);
const KEPT = new Set([
  'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'font-style', 'text-decoration-line',
  'text-underline-style', 'white-space', 'overflow-wrap', 'word-wrap', 'text-align', 'vertical-align', 'display',
  'mso-number-format', 'width',
  ...SIDES.flatMap((side) => BORDER_PARTS.map((part) => `border-${side}-${part}`)),
]);

/** Splits at `separator` outside quotes and brackets; a backslash keeps the next character. */
export function splitOutside(text: string, separator: (char: string) => boolean): string[] {
  const pieces: string[] = [];
  let quote = '';
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') i += 1;
    else if (quote) quote = char === quote ? '' : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth <= 0 && separator(char)) {
      pieces.push(text.slice(from, i));
      from = i + 1;
    }
  }
  pieces.push(text.slice(from));
  return pieces;
}

const words = (value: string) => splitOutside(value, (c) => ' \t\n\r\f'.includes(c)).filter(Boolean);

/** The value without its quotes and CSS escapes. */
export function unquote(value: string): string {
  const quoted = value.length > 1 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]);
  const inner = quoted ? value.slice(1, -1) : value;
  return inner.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|([\s\S]))/g, (_, hex: string | undefined, char: string) => {
    if (hex === undefined) return char;
    const code = parseInt(hex, 16);
    // Half a surrogate pair is no character.
    const character = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return String.fromCodePoint(character ? code : 0xfffd);
  });
}

function set(into: Declarations, name: string, value: string): void {
  if (KEPT.has(name)) into.set(name, value);
}

/** `border` and `border-<side>`: a part that is not said goes back to its default. */
function setBorder(into: Declarations, sides: readonly string[], value: string): void {
  let style = 'none';
  let width = '';
  let color = '';
  for (const word of words(value)) {
    const lower = word.toLowerCase();
    if (LINE_STYLES.has(lower)) style = lower;
    else if (isColor(word)) color = word;
    else width = lower;
  }
  for (const side of sides) {
    set(into, `border-${side}-style`, style);
    set(into, `border-${side}-width`, width);
    set(into, `border-${side}-color`, color);
  }
}

function expand(into: Declarations, name: string, value: string): void {
  if (name === 'border') return setBorder(into, SIDES, value);
  const side = SIDES.find((s) => name === `border-${s}`);
  if (side) return setBorder(into, [side], value);
  const part = BORDER_PARTS.find((p) => name === `border-${p}`);
  if (part) {
    // One to four values, clockwise from the top; a missing one takes its opposite.
    const [top, right = top, bottom = top, left = right] = words(value);
    [top, right, bottom, left].forEach((v, i) => set(into, `border-${SIDES[i]}-${part}`, v ?? ''));
    return;
  }
  if (name === 'background') {
    const color = value.toLowerCase() === 'none' ? 'transparent' : words(value).find(isColor);
    return set(into, 'background-color', color ?? 'transparent');
  }
  set(into, name === 'text-decoration' ? 'text-decoration-line' : name, value);
}

/** Applies the declarations of one rule or `style` attribute over what `into` holds. */
export function readDeclarations(text: string, into: Declarations = new Map()): Declarations {
  for (const declaration of splitOutside(text, (c) => c === ';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const name = declaration.slice(0, colon).trim().toLowerCase();
    let value = declaration.slice(colon + 1).trim();
    if (value.length > MAX_VALUE) continue;
    const important = value.lastIndexOf('!');
    if (important >= 0 && value.slice(important + 1).trim().toLowerCase() === 'important') value = value.slice(0, important).trim();
    if (value) expand(into, name, value);
  }
  return into;
}

export interface StyleSheet {
  cell: Declarations;
  classes: Map<string, Declarations>;
  /** By class and property, how late in the stylesheet the value was said. */
  ranks: Map<string, Map<string, number>>;
  rules: number;
}

export const emptyStyleSheet = (): StyleSheet => ({ cell: new Map(), classes: new Map(), ranks: new Map(), rules: 0 });

/** Takes comments out, but not what only looks like one inside a quoted value. */
function withoutComments(text: string): string {
  const pieces: string[] = [];
  let quote = '';
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') i += 1;
    // A line break ends a string that was never closed.
    else if (quote) quote = char === quote || char === '\n' || char === '\r' || char === '\f' ? '' : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '/' && text[i + 1] === '*') {
      pieces.push(text.slice(from, i), ' ');
      const close = text.indexOf('*/', i + 2);
      from = close < 0 ? text.length : close + 2;
      i = from - 1;
    }
  }
  pieces.push(text.slice(from));
  return pieces.join('').replaceAll('<!--', ' ').replaceAll('-->', ' ');
}

// Tag names take any case, class names keep theirs.
const SELECTOR = /^(?:[Tt][Dd]|(?:[Tt][Dd])?\.([A-Za-z_-][\w-]*))$/;

function addRule(sheet: StyleSheet, selectors: string, body: string): void {
  if (selectors.trimStart().startsWith('@')) return;
  const declarations = readDeclarations(body);
  const names = selectors.split(',').map((selector) => selector.trim());
  // A rule that also names `body` sets the font of a whole document, as LibreOffice's does.
  const documentWide = names.some((name) => name.toLowerCase() === 'body');
  const rank = (sheet.rules += 1);
  for (const name of names) {
    const match = SELECTOR.exec(name);
    if (!match || (match[1] === undefined && documentWide)) continue;
    let target = sheet.cell;
    let ranks: Map<string, number> | undefined;
    if (match[1] !== undefined) {
      target = sheet.classes.get(match[1]) ?? new Map();
      sheet.classes.set(match[1], target);
      ranks = sheet.ranks.get(match[1]) ?? new Map();
      sheet.ranks.set(match[1], ranks);
    }
    for (const [property, value] of declarations) {
      target.set(property, value);
      ranks?.set(property, rank);
    }
  }
}

/** The rules for `td` and for classes, which is how applications style a copied table. */
export function readStyleSheet(text: string, sheet: StyleSheet = emptyStyleSheet()): StyleSheet {
  const css = withoutComments(text);
  let quote = '';
  let depth = 0;
  let from = 0;
  let selectors = '';
  for (let i = 0; i < css.length; i += 1) {
    const char = css[i];
    if (char === '\\') i += 1;
    else if (quote) quote = char === quote ? '' : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '{') {
      if (depth === 0) {
        selectors = css.slice(from, i);
        from = i + 1;
      }
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) addRule(sheet, selectors, css.slice(from, i));
      if (depth <= 0) {
        depth = 0;
        from = i + 1;
      }
    } else if (char === ';' && depth === 0) from = i + 1;
  }
  return sheet;
}
