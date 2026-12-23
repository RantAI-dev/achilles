// The film strip's state: the open slide by id, the chosen ones, and what follows when the deck's list changes.

export interface Strip {
  /** `null` only in a deck without slides. */
  open: string | null;
  /** In the order of the deck; holds the open one. */
  chosen: readonly string[];
  /** Where a range with Shift begins. */
  anchor: string | null;
  /** The list this was made for. */
  order: readonly string[];
}

export const EMPTY_STRIP: Strip = { open: null, chosen: [], anchor: null, order: [] };

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, at) => id === b[at]);

/** The first that stays after `gone` in the old order, else before it. */
function beside(before: readonly string[], gone: string | null, order: readonly string[]): string | null {
  const live = new Set(order);
  const at = gone === null ? -1 : before.indexOf(gone);
  const near = at < 0 ? undefined : (before.slice(at + 1).find((id) => live.has(id)) ?? before.slice(0, at).reverse().find((id) => live.has(id)));
  return near ?? order[0] ?? null;
}

/** The same object while nothing changes. */
export function follow(strip: Strip, order: readonly string[]): Strip {
  if (same(strip.order, order) && (strip.open !== null || order.length === 0)) return strip;
  const stays = strip.open !== null && order.includes(strip.open);
  const open = stays ? strip.open : beside(strip.order, strip.open, order);
  const kept = stays ? order.filter((id) => strip.chosen.includes(id)) : open === null ? [] : [open];
  const anchor = strip.anchor !== null && kept.includes(strip.anchor) ? strip.anchor : open;
  return { open, chosen: kept, anchor, order };
}

/** A click, or an arrow key, which moves like a click; `shift` takes the range, `toggle` is Ctrl or Cmd. */
export function press(strip: Strip, id: string, { shift, toggle }: { shift?: boolean; toggle?: boolean }): Strip {
  const { order, chosen } = strip;
  if (shift) {
    const [from, to] = [order.indexOf(strip.anchor ?? id), order.indexOf(id)].sort((a, b) => a - b);
    return { ...strip, open: id, chosen: order.slice(from, to + 1) };
  }
  if (toggle) {
    const next = chosen.includes(id) ? chosen.filter((other) => other !== id) : order.filter((other) => other === id || chosen.includes(other));
    if (next.length === 0) return strip;
    return { ...strip, open: next.includes(id) ? id : next[0], chosen: next, anchor: id };
  }
  return { ...strip, open: id, chosen: [id], anchor: id };
}

/** Slides just made or brought back: they are chosen and the first named one opens. */
export function choose(strip: Strip, ids: readonly string[], order: readonly string[] = strip.order): Strip {
  return { open: ids[0], chosen: order.filter((id) => ids.includes(id)), anchor: ids[0], order };
}

/**
 * The slide that the chosen ones go before so that they move one place (`null`: to the end), or
 * `undefined` when they cannot.
 */
export function moveTarget(order: readonly string[], chosen: readonly string[], by: -1 | 1): string | null | undefined {
  const rest = order.filter((id) => !chosen.includes(id));
  const first = order.findIndex((id) => chosen.includes(id));
  if (first < 0) return undefined;
  // How many of those that stay stand above the block once it has moved.
  const above = order.slice(0, first).length + by;
  if (above < 0 || above > rest.length) return undefined;
  return rest[above] ?? null;
}

const slides = (count: number) => `${count} ${count === 1 ? 'slide' : 'slides'}`;
const counted = (count: number, what: string) => (count === 0 ? '' : `${count === 1 ? 'Slide' : slides(count)} ${what}. `);

/** For a screen reader: what was added, removed or moved; `null` when the list is the same. */
export function orderWords(before: readonly string[], after: readonly string[]): string | null {
  if (same(before, after)) return null;
  const [had, has] = [new Set(before), new Set(after)];
  const added = after.filter((id) => !had.has(id)).length;
  const removed = before.filter((id) => !has.has(id)).length;
  if (added === 0 && removed === 0) return 'Slides moved.';
  return `${counted(added, 'added')}${counted(removed, 'removed')}${slides(after.length)}.`;
}
