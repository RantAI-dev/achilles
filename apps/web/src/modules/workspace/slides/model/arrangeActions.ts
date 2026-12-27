// Which box of a page lies above which, and which boxes go together.
import type { Planned, View } from './actions';
import { elementsOf, shownOn } from './boxActions';
import { newId } from './build';
import type { Ordered } from './copy';
import { placeBetween } from './positions';
import { id } from './values';
import { change, setting } from './writer';

export type Order = 'front' | 'back' | 'forward' | 'backward';

/** The shown boxes, the lowest first, as they stand after `how`. */
function reordered(shown: readonly Ordered[], moving: ReadonlySet<Ordered>, how: Order): Ordered[] {
  const stay = shown.filter((box) => !moving.has(box));
  if (how === 'front') return [...stay, ...moving];
  if (how === 'back') return [...moving, ...stay];
  const out = [...shown];
  // Each moving box passes the next one that stays; those that meet go on together.
  const up = how === 'forward';
  for (let at = up ? out.length - 2 : 1; up ? at >= 0 : at < out.length; at += up ? -1 : 1) {
    const next = up ? at + 1 : at - 1;
    if (moving.has(out[at]) && !moving.has(out[next])) [out[at], out[next]] = [out[next], out[at]];
  }
  return out;
}

export function planOrder(view: View, page: string, ids: readonly string[], how: Order): Planned<undefined> {
  const elements = elementsOf(view, page);
  if (!elements) return null;
  const onPage = shownOn(view, page);
  // Positions are worked out on copies, and written once each at the end.
  const all = elements.all.map((element) => ({ ...element }));
  const shown = all.filter((element) => onPage.has(element.id));
  const moving = new Set(shown.filter((element) => ids.includes(element.id)));
  const target = reordered(shown, moving, how);
  const under = (list: readonly Ordered[]) => {
    let stay = 0;
    return new Map(list.map((box) => [box, moving.has(box) ? stay : stay++]));
  };
  const before = under(shown);
  const after = under(target);
  // A box that stays among the same others keeps its position (W5).
  const moved = new Set([...moving].filter((box) => before.get(box) !== after.get(box)));
  if (moved.size === 0) return null;

  const rest = all.filter((element) => !moved.has(element));
  const up = how === 'front' || how === 'forward';
  for (let from = 0; from < target.length; from++) {
    if (!moved.has(target[from])) continue;
    let to = from + 1;
    while (to < target.length && moved.has(target[to])) to++;
    const run = target.slice(from, to);
    // Upwards a run goes right above the box it passed, downwards right below; past the last one, to the end.
    const at = up ? (to === target.length ? rest.length : rest.indexOf(target[from - 1]) + 1) : from === 0 ? 0 : rest.indexOf(target[to]);
    const placed = placeBetween(rest.map((element) => element.pos), at, run.length, view.random);
    if (!placed) return null;
    for (const shift of placed.moved) rest[shift.index].pos = shift.pos;
    run.forEach((box, index) => (box.pos = placed.made[index]));
    rest.splice(at, 0, ...run);
    from = to - 1;
  }
  return {
    result: undefined,
    writes: all
      .filter((element) => element.pos !== element.map.get('pos'))
      .map(({ map, pos }) => setting(() => map.set('pos', pos), pos)),
  };
}

const groupOf = ({ map }: Ordered): string | null => id(map.get('group'));

/** The boxes named that are shown, and all of the page that are not deleted. */
function picked(view: View, page: string, ids: readonly string[]) {
  const elements = elementsOf(view, page);
  if (!elements) return null;
  const onPage = shownOn(view, page);
  const chosen = elements.live.filter((element) => ids.includes(element.id) && onPage.has(element.id));
  return { live: elements.live, chosen, groups: new Set(chosen.flatMap((element) => groupOf(element) ?? [])) };
}

/** One group of the boxes and of all that is in their groups. */
export function planGroup(view: View, page: string, ids: readonly string[]): Planned<string | null> {
  const found = picked(view, page, ids);
  if (!found) return null;
  const members = found.live.filter((element) => found.chosen.includes(element) || found.groups.has(groupOf(element) ?? ''));
  const one = found.groups.size === 1 && members.every((element) => found.groups.has(groupOf(element) ?? ''));
  if (members.length < 2 || one) return null;
  const group = newId();
  return { result: group, writes: members.map(({ map }) => setting(() => map.set('group', group), group)) };
}

export function planUngroup(view: View, page: string, ids: readonly string[]): Planned<undefined> {
  const found = picked(view, page, ids);
  if (!found) return null;
  const writes = [...found.groups].flatMap((group) => {
    const members = found.live.filter((element) => groupOf(element) === group);
    // One box with a group of its own is in none (R9).
    return members.length < 2 ? [] : members.map(({ map }) => change(() => map.delete('group')));
  });
  return { result: undefined, writes };
}
