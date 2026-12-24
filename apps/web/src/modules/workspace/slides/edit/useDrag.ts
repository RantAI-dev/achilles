/* One pointer at a time on the overlay: a press selects, and a drag becomes places for boxes. */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import type { Frame, Page, SlideElement } from '../deck';
import { EMU_PER_PX } from '../stage/units';
import { changed, dragged, type Dragged, type Grip, type Mods } from './drag';
import { around, bounds, pagePoint, toFrame, type GuideLine, type Point } from './geometry';
import { guides } from './guides';
import { hitTest, type Hit } from './hitTest';
import { inBox, pressed, released } from './selection';
import { itemOf, type Handle, type Item, type Placements } from './transform';
import { boxButton, groupIds } from './useKeys';

interface Input {
  page: Page;
  /** The boxes of the page itself. */
  own: readonly SlideElement[];
  scale: number;
  selection: readonly string[];
  editable: boolean;
  onSelect: (ids: readonly string[]) => void;
  onDrag: (places: Placements | null) => void;
  onPlace: (places: Placements, options: { copy: boolean }) => void;
}

/** What the overlay draws while the pointer is down. */
export interface Preview {
  places: Placements;
  lines: GuideLine[];
  band: Frame | null;
  copy: boolean;
}

interface Press {
  page: string;
  pointer: number;
  client: readonly [number, number];
  at: readonly [number, number];
  from: Point;
  mods: Mods;
  hit: Hit | null;
  /** The selection when the pointer went down. */
  before: readonly string[];
  /** A finger beside the selection, which scrolls unless it only taps. */
  tap: boolean;
  touch: boolean;
  /** `null` while it can only select. */
  grip: Grip | null;
  items: Item[];
  others: Frame[];
  moved: boolean;
  result: Dragged | null;
  sent: boolean;
  frame: number;
}

/** CSS pixels on screen as a length on the page. */
export const reach = (px: number, scale: number) => (px * EMU_PER_PX) / scale;

const modsOf = (event: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }): Mods => ({
  shift: event.shiftKey,
  alt: event.altKey,
  ctrl: event.ctrlKey || event.metaKey,
});

const gripOf = (handle: string): Grip =>
  handle === 'turn' ? { type: 'turn' } : handle === 'start' || handle === 'end' ? { type: 'end', end: handle === 'end' ? 1 : 0 } : { type: 'resize', handle: handle as Handle };

/** A selected box whose frame holds the point, so that a hollow one can be dragged by its middle. */
export function selectedUnder(own: readonly SlideElement[], selection: readonly string[], point: Point): Hit | null {
  const under = [...own].reverse().find((element) => {
    if (!selection.includes(element.id)) return false;
    const [x, y] = toFrame(point, element.frame, element.rot);
    return x >= 0 && y >= 0 && x <= element.frame[2] && y <= element.frame[3];
  });
  return under ? { id: under.id, ids: groupIds(own, under) } : null;
}

export function useDrag(input: Input, root: RefObject<HTMLDivElement | null>) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const press = useRef<Press | null>(null);
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });

  const pointOf = ([x, y]: readonly [number, number]) =>
    pagePoint([x, y], root.current?.getBoundingClientRect() ?? { left: 0, top: 0 }, latest.current.scale);

  const select = (ids: readonly string[]) => {
    const { selection, onSelect } = latest.current;
    if (ids.length !== selection.length || ids.some((id, i) => id !== selection[i])) onSelect(ids);
  };

  /** Ends the press, taking the frame not yet sent with it. */
  const take = () => {
    const held = press.current;
    if (!held) return null;
    press.current = null;
    cancelAnimationFrame(held.frame);
    setPreview(null);
    if (root.current?.hasPointerCapture?.(held.pointer)) root.current.releasePointerCapture(held.pointer);
    return held;
  };

  const cancel = () => {
    const held = take();
    if (held?.sent) latest.current.onDrag(null);
    return held !== null;
  };

  const update = (held: Press) => {
    const { page, scale } = latest.current;
    const to = pointOf(held.at);
    if (!held.grip) {
      if (!held.hit) setPreview({ places: {}, lines: [], band: around([held.from, to]), copy: false });
      return;
    }
    const snap = (moving: Frame) => guides(moving, held.others, page.size, reach(6, scale));
    held.result = dragged(held.grip, held.items, held.from, to, held.mods, snap);
    const { places, lines, copy } = held.result;
    setPreview({ places, lines, band: null, copy });
    held.frame ||= requestAnimationFrame(() => {
      held.frame = 0;
      held.sent = true;
      if (held.result) latest.current.onDrag(held.result.places);
    });
  };

  const onPointerDown = (event: PointerEvent) => {
    if (press.current || event.button !== 0) return;
    const { page, own, scale, selection, editable } = latest.current;
    const handle = (event.target as Element).closest('[data-handle]')?.getAttribute('data-handle');
    const touch = event.pointerType === 'touch';
    const client = [event.clientX, event.clientY] as const;
    const from = pointOf(client);
    let hit: Hit | null = null;
    let ids = selection;
    let grip: Grip | null = handle ? gripOf(handle) : null;
    let tap = false;
    if (!handle) {
      hit = hitTest(page.elements, from, reach(touch ? 12 : 6, scale), page.type) ?? selectedUnder(own, selection, from);
      tap = touch && !(hit && selection.includes(hit.id));
      if (hit && !tap) {
        ids = pressed(selection, hit, event.shiftKey);
        select(ids);
        if (editable && ids.includes(hit.id)) grip = { type: 'move' };
      }
    }
    press.current = {
      page: page.id,
      pointer: event.pointerId,
      client,
      at: client,
      from,
      mods: modsOf(event),
      hit,
      before: selection,
      tap,
      touch,
      grip,
      items: own.filter((element) => ids.includes(element.id)).map(itemOf),
      others: own.filter((element) => !ids.includes(element.id)).map((element) => bounds(element.frame, element.rot)),
      moved: false,
      result: null,
      sent: false,
      frame: 0,
    };
    if (tap) return;
    // Keeps the browser from selecting text or moving the focus itself.
    event.preventDefault();
    root.current?.setPointerCapture?.(event.pointerId);
    if (handle) return;
    (hit ? boxButton(root.current, hit.id) : root.current)?.focus({ preventScroll: true });
  };

  const onPointerMove = (event: PointerEvent) => {
    const held = press.current;
    if (!held || event.pointerId !== held.pointer) return;
    const [x, y] = [event.clientX, event.clientY];
    held.moved ||= Math.hypot(x - held.client[0], y - held.client[1]) >= (held.touch ? 8 : 4);
    if (!held.moved || held.tap) return;
    held.at = [x, y];
    held.mods = modsOf(event);
    update(held);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (press.current?.pointer !== event.pointerId) return;
    // The release has a point and keys of its own; the frame this asks for is dropped with the press.
    onPointerMove(event);
    const held = take();
    if (!held) return;
    const { own, onPlace, onDrag } = latest.current;
    const { hit, grip, before, result } = held;
    if (held.tap) {
      if (!held.moved) select(hit ? released(before, hit) : []);
      return;
    }
    if (held.moved) {
      if (grip && result) {
        if (changed(held.items, result.places)) onPlace(result.places, { copy: result.copy });
      } else if (!hit) {
        const found = inBox(own, around([held.from, pointOf(held.at)]));
        select(held.mods.shift ? [...before, ...found.filter((id) => !before.includes(id))] : found);
      }
    } else if (!held.mods.shift) {
      if (hit) select(released(before, hit));
      else if (!grip) select([]);
    }
    if (held.sent) onDrag(null);
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (press.current?.pointer === event.pointerId) cancel();
  };

  const onLostPointerCapture = (event: PointerEvent) => {
    // It bubbles: what a box under the overlay gives up is not the overlay's loss.
    if (event.target === event.currentTarget) onPointerCancel(event);
  };

  const { page, own, editable } = input;
  useLayoutEffect(() => {
    const held = press.current;
    if (!held) return;
    const gone = held.grip !== null && (!editable || held.items.some((item) => !own.some((element) => element.id === item.id)));
    if (gone || held.page !== page.id) cancel();
  }, [page.id, own, editable]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const held = press.current;
      if (!held) return;
      if (event.type === 'keydown' && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (!held.moved || held.tap || !['Shift', 'Alt', 'Control', 'Meta'].includes(event.key)) return;
      // Alt alone would otherwise open the menu of the window.
      event.preventDefault();
      held.mods = modsOf(event);
      update(held);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      cancel();
    };
    // Both read refs only, so those of the first render do.
  }, []);

  return { preview, handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture } };
}
