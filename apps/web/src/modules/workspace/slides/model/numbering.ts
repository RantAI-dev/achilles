// Rule R10: the numbers of the paragraphs of one body.
import type { ListKind, Numbering } from './styleValues';

export interface Numbered {
  level: number;
  list: ListKind;
  numbering: Numbering;
  /** 1 where the paragraph has none. */
  start: number;
}

/** The number of each paragraph, `null` for one without number. */
export function numberParagraphs(paragraphs: readonly Numbered[]): (number | null)[] {
  // The last paragraph of each level with no paragraph of a lower level after it.
  const open: ({ item: Numbered; number: number | null } | undefined)[] = [];
  return paragraphs.map((item) => {
    open.length = Math.min(open.length, item.level + 1);
    const before = open[item.level];
    let number: number | null = null;
    if (item.list === 'number') {
      const goesOn = before?.item.list === 'number' && before.item.numbering === item.numbering && before.item.start === item.start;
      number = goesOn ? (before.number as number) + 1 : item.start;
    }
    open[item.level] = { item, number };
    return number;
  });
}

const ROMAN: readonly (readonly [number, string])[] = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
];

function roman(number: number): string {
  let rest = number;
  let out = '';
  for (const [value, sign] of ROMAN) {
    for (; rest >= value; rest -= value) out += sign;
  }
  return out;
}

/** After z come aa, bb and so on, then three letters. */
const letters = (number: number) => String.fromCharCode(97 + ((number - 1) % 26)).repeat(Math.floor((number - 1) / 26) + 1);

export function formatNumber(number: number, numbering: Numbering): string {
  const [kind, tail] = [numbering[0], numbering[1]];
  let digits = String(number);
  if (number <= 3999 && kind !== '1') {
    const word = kind === 'a' || kind === 'A' ? letters(number) : roman(number);
    digits = kind === 'A' || kind === 'I' ? word.toUpperCase() : word;
  }
  return digits + tail;
}
