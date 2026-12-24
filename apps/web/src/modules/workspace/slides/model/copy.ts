// A slide, box or table of the document as data for a new one: new ids everywhere inside, the text
// with its marks, and only what the rules read.
import * as Y from 'yjs';
import type { Limited } from './actions';
import { newId, type BoxSpec, type CellSpec, type PageSpec } from './build';
import * as rule from './keyValues';
import { ATTRIBUTE_RULES, BOX_RULES, CELL_RULES, keep, MARK_RULES, SLIDE_RULES, TRACK_RULES, type Values } from './keys';
import { LIMIT } from './limits';
import { fragment, inOrder, readTracks, sharedMap, type Kind } from './raw';
import { bodyUnits, readBody, type RawParagraph } from './text';
import { id, oneOf, position } from './values';

/** A thing that cannot be copied within a limit of one body or one table. */
export class TooLarge {
  constructor(readonly limited: Limited) {}
}

export interface Ordered { id: string; pos: string; map: Y.Map<unknown> }

/** The things of a Map of things that have a position, in order. */
export function ordered(value: unknown): Ordered[] {
  return [...(sharedMap(value) ?? [])]
    .flatMap(([key, map]) => {
      const pos = map instanceof Y.Map ? position(map.get('pos')) : null;
      return pos === null ? [] : [{ id: key, pos, map: map as Y.Map<unknown> }];
    })
    .sort(inOrder);
}

export const kindOf = (map: Y.Map<unknown>): Kind | null => oneOf(map.get('kind'), ['text', 'shape', 'line', 'image', 'table']);

/** The paragraphs of a stored body with only what the rules read. */
export function copyBody(value: unknown): RawParagraph[] {
  const body = fragment(value);
  const paragraphs = readBody(body).map(({ attrs, items }) => ({
    attrs: keep(Object.entries(attrs), ATTRIBUTE_RULES),
    items: items.map((item) => ('el' in item ? item : { text: item.text, marks: keep(Object.entries(item.marks), MARK_RULES) })),
  }));
  if (paragraphs.length > LIMIT.paragraphs || bodyUnits(body) > LIMIT.units) throw new TooLarge('text');
  return paragraphs;
}

/** The live rows or columns under new ids, and where the end of a merge goes (R8). */
function copyTracks(value: unknown) {
  // A row or column the reader leaves out stays behind (R1).
  const shown = new Set(readTracks(value).map((track) => track.id));
  const all = ordered(value).filter((track) => shown.has(track.id));
  const live = all.filter(({ map }) => map.get('deleted') !== true);
  if (live.length > LIMIT.tracks) throw new TooLarge('table');
  const renamed = new Map(live.map((track) => [track.id, newId()]));
  const entries = live.map(({ id: old, map }): [string, Values] => [renamed.get(old)!, keep(map, TRACK_RULES)]);
  const end = (old: string): string | undefined => {
    let at = all.findIndex((track) => track.id === old);
    while (at >= 0 && !renamed.has(all[at].id)) at -= 1;
    return at < 0 ? undefined : renamed.get(all[at].id);
  };
  return { renamed, entries, end };
}

function copyTable(map: Y.Map<unknown>): NonNullable<BoxSpec['table']> {
  const rows = copyTracks(map.get('rows'));
  const cols = copyTracks(map.get('cols'));
  const crossings = new Map<string, Y.Map<unknown>[]>();
  const stored = [...(sharedMap(map.get('cells')) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [key, cell] of stored) {
    const [row, col] = key.split(':');
    const [newRow, newCol] = [rows.renamed.get(row), cols.renamed.get(col)];
    if (!newRow || !newCol || !(cell instanceof Y.Map)) continue;
    const crossing = `${newRow}:${newCol}`;
    crossings.set(crossing, [...(crossings.get(crossing) ?? []), cell as Y.Map<unknown>]);
  }
  const cells: [string, CellSpec][] = [];
  for (const [crossing, held] of crossings) {
    // In the order of the old keys, or another cell of the crossing would now be the lowest (R7).
    const nonces = held.map(newId).sort();
    held.forEach((cell, at) => {
      const values = keep(cell, CELL_RULES);
      const span = rule.spanTo(cell.get('spanTo'));
      const [row, col] = span ? [rows.end(span[0]), cols.end(span[1])] : [];
      if (row && col) values.spanTo = [row, col];
      cells.push([`${crossing}:${nonces[at]}`, { values, body: copyBody(cell.get('body')) }]);
    });
  }
  if (cells.length > 10_000) throw new TooLarge('table');
  return { rows: rows.entries, cols: cols.entries, cells };
}

/**
 * One element, with `values` over what it holds. `null` when it lacks what a new one must have.
 * `groups` gives each group of the source its new id.
 */
export function copyBox(map: Y.Map<unknown>, groups: Map<string, string>, values: Values): BoxSpec | null {
  const kind = kindOf(map);
  if (!kind) return null;
  const held: Values = { kind, ...keep(map, BOX_RULES[kind]), ...values };
  const group = id(held.group);
  if (group !== null) {
    if (!groups.has(group)) groups.set(group, newId());
    held.group = groups.get(group);
  }
  if (kind === 'shape') held.geom ??= 'rect';
  const placed = held.ph !== undefined;
  if (!placed && (held.frame === undefined || (kind === 'image' && held.image === undefined))) return null;
  if (kind === 'table') return { values: held, table: copyTable(map) };
  return kind === 'text' || kind === 'shape' ? { values: held, body: copyBody(map.get('body')) } : { values: held };
}

/** A slide under `parent`, without the elements that are deleted. */
export function copySlide(map: Y.Map<unknown>, pos: string, parent: string): PageSpec {
  const groups = new Map<string, string>();
  const elements = ordered(map.get('elements')).flatMap((element): [string, BoxSpec][] => {
    if (element.map.get('deleted') === true) return [];
    const spec = copyBox(element.map, groups, { pos: element.pos });
    return spec ? [[newId(), spec]] : [];
  });
  return { values: { type: 'slide', parent, ...keep(map, SLIDE_RULES), pos }, notes: copyBody(map.get('notes')), elements };
}
