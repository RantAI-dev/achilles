/** A stored formula with addresses, read from the document alone, for text that only a person reads. */
import { columnName } from '../grid/columnName';
import type { SheetMirror } from '../model/sheetMirror';
import { mapTokens, type Coord, type Corner, type Token } from '../model/tokens';
import { quoted } from './pointing';

const GONE = '#REF!';

type Line = 'rows' | 'cols';

/** `edge`: which way an end that was deleted moves, so that an area shrinks around what is left. */
function number(sheet: SheetMirror, line: Line, { at }: Coord, edge: 'first' | 'last' | 'only'): number | null {
  if (typeof at === 'number') return at;
  const found = sheet[line].numberOf(at);
  if (found !== null || edge === 'only') return found;
  const reach = sheet[line].reach(at);
  return reach ? (edge === 'first' ? reach.before + 1 : reach.through) : null;
}

const column = (value: number, { absolute }: Coord) => `${absolute ? '$' : ''}${columnName(value)}`;
const row = (value: number, { absolute }: Coord) => `${absolute ? '$' : ''}${value}`;

function corner(sheet: SheetMirror, { row: r, col: c }: Corner, edge: 'first' | 'last' | 'only'): [number, number, string] | null {
  const down = number(sheet, 'rows', r, edge);
  const across = number(sheet, 'cols', c, edge);
  return down === null || across === null ? null : [down, across, column(across, c) + row(down, r)];
}

function address(sheet: SheetMirror, { reference }: Token): string | null {
  if (reference.shape === 'cell') return corner(sheet, reference.first, 'only')?.[2] ?? null;
  if (reference.shape === 'range') {
    const first = corner(sheet, reference.first, 'first');
    const last = corner(sheet, reference.last, 'last');
    return first && last && first[0] <= last[0] && first[1] <= last[1] ? `${first[2]}:${last[2]}` : null;
  }
  const line = reference.shape;
  const first = number(sheet, line, reference.first, 'first');
  const last = number(sheet, line, reference.last, 'last');
  const name = line === 'cols' ? column : row;
  return first !== null && last !== null && first <= last ? `${name(first, reference.first)}:${name(last, reference.last)}` : null;
}

export function a1Formula(
  formula: string,
  own: string,
  sheetOf: (id: string) => SheetMirror | null,
  shown?: ReadonlyMap<string, string>,
): string {
  return mapTokens(formula, (token) => {
    const sheet = sheetOf(token.sheet ?? own);
    const found = sheet && address(sheet, token);
    if (!sheet || !found) return GONE;
    const name = shown?.get(sheet.id) ?? sheet.map.get('name');
    return sheet.id === own ? found : `${quoted(typeof name === 'string' ? name : 'Sheet')}!${found}`;
  });
}
