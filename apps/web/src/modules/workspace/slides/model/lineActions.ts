// A part of the outline, or an end, set on several boxes: each keeps the rest of its own.
import type { LinePart, Planned, View } from './actions';
import { elementsOf, patch, shownOn } from './boxActions';
import { kindOf } from './copy';
import * as rule from './keyValues';
import { BOX_RULES } from './keys';
import { color, line, type LineValue } from './styleValues';
import { same } from './values';

type Solid = Extract<LineValue, { type: 'solid' }>;

/** What a box without an outline gets when one part of it is chosen. */
const THIN: Solid = { type: 'solid', color: { c: 'tx1' }, width: 12_700 };

/** `held` is what the box is seen with, as it is written: a theme colour of its layout stays one. */
function outline(held: LineValue | null, part: LinePart): LineValue | null {
  if (part.none) return { type: 'none' };
  if (part.color === undefined && part.width === undefined && part.dash === undefined) return null;
  const base = held?.type === 'solid' ? held : THIN;
  const dash = part.dash ?? base.dash ?? 'solid';
  const next: Solid = { type: 'solid', color: part.color ? (color(part.color) ?? base.color) : base.color, width: part.width ?? base.width };
  if (dash !== 'solid') next.dash = dash;
  return line(next) && next;
}

export function planSetLine(view: View, page: string, ids: readonly string[], part: LinePart): Planned<undefined> {
  const found = elementsOf(view, page)?.live.filter((element) => ids.includes(element.id)) ?? [];
  const shown = shownOn(view, page);
  const writes = found.flatMap(({ id, map }) => {
    const rules = BOX_RULES[kindOf(map)!];
    const seen = shown.get(id);
    const keys: [string, unknown][] = [];
    const stroke = Object.hasOwn(rules, 'stroke') ? outline(view.read.outline(page, id), part) : null;
    if (stroke && !same(map.get('stroke'), stroke)) keys.push(['stroke', stroke]);
    if (Object.hasOwn(rules, 'ends') && (part.start || part.end)) {
      const [start, end] = rule.ends(map.get('ends')) ?? (seen?.kind === 'line' ? seen.ends : ['none', 'none']);
      const ends = [part.start ?? start, part.end ?? end];
      if (rule.ends(ends) && !same(map.get('ends'), ends)) keys.push(['ends', ends]);
    }
    return patch(map, keys);
  });
  return { result: undefined, writes };
}
