/* What can be done to where the chosen boxes are: their order, their places and their groups. */
import { align, centreOnPage, distribute, units, type Align, type Axis } from '../../edit/arrange';
import type { Placements } from '../../edit/transform';
import type { Order } from '../../model/actions';
import { chosenOf, written, type LooksGround } from './ground';

const ORDERED: Record<Order, string> = { front: 'Brought to front', forward: 'Brought forward', backward: 'Sent backward', back: 'Sent to back' };

export function arranging(ground: LooksGround) {
  const { model, page, selection, say, announce, may } = ground;
  const chosen = chosenOf(ground);

  const run = (write: (on: string) => unknown, words: string) => {
    if (!page || !may() || selection.length === 0) return;
    if (written(say, write(page.id))) announce(words);
  };
  const place = (places: Placements, words: string) => run((on) => model.actions.place(on, new Map(Object.entries(places))), words);

  const apart = units(chosen).length;
  const grouped = chosen.some((box) => box.group !== null);
  return {
    /** What the chosen boxes can take. */
    can: {
      space: apart >= 3,
      group: chosen.length > 1 && !(apart === 1 && grouped),
      ungroup: grouped,
    },
    order: (how: Order) => run((on) => model.actions.order(on, selection, how), ORDERED[how]),
    group: () => run((on) => model.actions.group(on, selection), 'Grouped'),
    ungroup: () => run((on) => model.actions.ungroup(on, selection), 'Ungrouped'),
    align: (how: Align) => page && place(align(chosen, how, page.size), 'Aligned'),
    space: (axis: Axis) => page && place(distribute(chosen, axis), 'Spaced evenly'),
    centre: (axis: Axis) => page && place(centreOnPage(chosen, axis, page.size), 'Centred on the slide'),
  };
}

export type Arranging = ReturnType<typeof arranging>;
