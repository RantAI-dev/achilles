import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { WIDGETS, type PlacedWidget, type WidgetId, type WidgetSize } from './homeLayout';
import { GRID_COLS, resolveLayout, spotsToSave, type Box, type Narrow, type Spot } from './homePlacement';
import { HomeWidgetToolbar } from './HomeWidgetToolbar';
import { needsHold, startHold, type Hold } from './homeHold';
import { focusAfterRemoval, neighbourOf } from './homeFocus';

const EASE = 'cubic-bezier(0.23, 1, 0.32, 1)';
/** Grid rows are 4 px; a widget spans as many as it is tall. Its pb-8 is the space under it. */
const ROW = 4;
/** Under this width a third becomes a half and the rest the full row. */
const NARROW = 860;
const PHONE = 480;
/** One Up/Down key press with nothing in the way moves this many rows. */
const KEY_STEP = 10;
/** A dragged widget's top snaps to every this many rows. */
const Y_SNAP = 8;

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const area = (b: Box) => ({ gridColumn: `${b.x + 1} / span ${b.w}`, gridRow: `${b.y + 1} / span ${b.h}` });
const spotsOf = (boxes: Box[]) => new Map(boxes.map((b) => [b.id, { x: b.x, y: b.y }]));
/** Every widget pinned where it is drawn now, so moving one leaves the others in place. */
const pinned = (layout: PlacedWidget[], boxes: Box[]): PlacedWidget[] => {
  const at = spotsOf(boxes);
  return layout.map((w) => ({ ...w, ...at.get(w.id) }));
};

interface HomeWidgetGridProps {
  layout: PlacedWidget[];
  editing: boolean;
  renderWidget: (w: PlacedWidget) => React.ReactNode;
  /** Stores where widgets now sit, after a drag or a keyboard move (only the moved one while Home is narrow). */
  onPlace: (at: Map<WidgetId, Spot>) => void;
  onResize: (id: WidgetId, size: WidgetSize) => void;
  onRemove: (id: WidgetId) => void;
  /** The element that scrolls Home, for scrolling while a widget is dragged near its edge. */
  scrollRef: React.RefObject<HTMLElement | null>;
}

interface Drag {
  id: WidgetId;
  pointerId: number;
  startX: number;
  startY: number;
  /** Where the pointer grabbed the widget, from its top-left corner. */
  grabX: number;
  grabY: number;
  x: number;
  y: number;
  active: boolean;
  /** A finger may drag only once its press has armed; a mouse or pen always can. */
  armed: boolean;
  hold?: Hold;
  raf: number;
}

export const HomeWidgetGrid: React.FC<HomeWidgetGridProps> = ({ layout, editing, renderWidget, onPlace, onResize, onRemove, scrollRef }) => {
  const gridRef = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<WidgetId, HTMLDivElement>());
  const before = useRef<Map<WidgetId, DOMRect> | null>(null);
  const drag = useRef<Drag | null>(null);
  const justDragged = useRef(false);
  /** After a remove: the widget to focus once the layout has dropped the removed one. */
  const refocus = useRef<{ removed: WidgetId; to: WidgetId | null } | null>(null);
  /** The widget a long press has just armed (it lifts a little). */
  const [pressed, setPressed] = useState<WidgetId | null>(null);
  const [heights, setHeights] = useState<Partial<Record<WidgetId, number>>>({});
  const [narrow, setNarrow] = useState<Narrow>(false);
  /** While dragging: the layout pinned at drag start, and the spot the pointer is over. */
  const [frozen, setFrozen] = useState<PlacedWidget[] | null>(null);
  const [target, setTarget] = useState<({ id: WidgetId } & Spot) | null>(null);
  const [announce, setAnnounce] = useState('');
  const observer = useRef<ResizeObserver | null>(null);

  const list = frozen ?? layout;
  const boxes = resolveLayout(list, heights, narrow, target ?? undefined);
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const bottom = Math.max(0, ...boxes.map((b) => b.y + b.h));
  // Read by the window listeners, which are bound once.
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const boxesRef = useRef(boxes);
  boxesRef.current = boxes;
  const onPlaceRef = useRef(onPlace);
  onPlaceRef.current = onPlace;
  const pinnedRef = useRef(() => pinned(layout, boxes));
  pinnedRef.current = () => pinned(layout, boxes);
  /** What to store once `id` has been moved and the grid is drawn as `drawn`. */
  const toSave = (drawn: Box[], id: WidgetId) => spotsToSave(layout, drawn, id, heights, narrow);
  const toSaveRef = useRef(toSave);
  toSaveRef.current = toSave;

  /** Reads each widget's height; true when one changed, so the layout is drawn again first. */
  const measure = () => {
    const next: Partial<Record<WidgetId, number>> = {};
    let changed = false;
    nodes.current.forEach((el, id) => {
      const inner = el.lastElementChild as HTMLElement | null;
      if (!inner) return;
      next[id] = Math.ceil(inner.offsetHeight / ROW);
      if (next[id] !== heights[id]) changed = true;
    });
    if (changed) setHeights((h) => ({ ...h, ...next }));
    return changed;
  };

  // Content grows as data loads; the grid narrows with the window or a side panel.
  const live = useRef({ measure });
  live.current.measure = measure;
  useEffect(() => {
    const ro = new ResizeObserver(() => {
      const grid = gridRef.current;
      if (grid) setNarrow(grid.clientWidth < PHONE ? 'phone' : grid.clientWidth < NARROW);
      live.current.measure();
    });
    if (gridRef.current) ro.observe(gridRef.current);
    nodes.current.forEach((el) => el.lastElementChild && ro.observe(el.lastElementChild));
    observer.current = ro;
    return () => ro.disconnect();
  }, []);

  /** Remembers where every widget is, so the next layout can slide them from there (FLIP). */
  const snapshot = () => {
    before.current ??= new Map([...nodes.current].map(([id, el]) => [id, el.getBoundingClientRect()]));
  };

  /** Keeps the dragged widget under the pointer, wherever its slot is. */
  const follow = () => {
    const d = drag.current;
    const el = d && nodes.current.get(d.id);
    const grid = gridRef.current?.getBoundingClientRect();
    if (!d || !el || !grid) return;
    el.style.transform = `translate(${d.x - d.grabX - (grid.left + el.offsetLeft)}px, ${d.y - d.grabY - (grid.top + el.offsetTop)}px)`;
  };

  useLayoutEffect(() => {
    // A height that changed redraws first; the slide waits for the settled layout.
    if (measure()) return;
    const prev = before.current;
    before.current = null;
    if (drag.current?.active) follow();
    if (!prev || reducedMotion()) return;
    nodes.current.forEach((el, id) => {
      if (id === drag.current?.id) return;
      const from = prev.get(id);
      el.getAnimations().forEach((a) => a.id === 'flip' && a.cancel());
      if (!from) {
        el.animate([{ opacity: 0, transform: 'translateY(6px) scale(0.985)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: EASE });
        return;
      }
      const to = el.getBoundingClientRect();
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      if (Math.abs(dx) + Math.abs(dy) < 1) return;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 260, easing: EASE, id: 'flip' });
    });
  });

  /** The grid cell under the dragged widget's top-left corner. */
  const spotUnderPointer = (d: Drag, w: number): Spot | null => {
    const el = gridRef.current;
    if (!el) return null;
    const grid = el.getBoundingClientRect();
    // The column gap narrows on a phone, so it is read from the grid rather than assumed.
    const pitch = (grid.width + (parseFloat(getComputedStyle(el).columnGap) || 0)) / GRID_COLS;
    const x = Math.round((d.x - d.grabX - grid.left) / pitch);
    // Steps of 32 px, so the widgets below do not twitch with every pixel the pointer moves.
    const y = Math.round((d.y - d.grabY - grid.top) / (ROW * Y_SNAP)) * Y_SNAP;
    return { x: Math.max(0, Math.min(GRID_COLS - w, x)), y: Math.max(0, y) };
  };

  const aim = () => {
    const d = drag.current;
    const box = d && byIdRef.current.get(d.id);
    if (!d || !box) return;
    const spot = spotUnderPointer(d, box.w);
    if (!spot) return;
    setTarget((t) => {
      if (t && t.x === spot.x && t.y === spot.y) return t;
      snapshot();
      return { id: d.id, ...spot };
    });
  };

  // Near the top or bottom edge of Home, keep scrolling while dragging.
  const tick = () => {
    const d = drag.current;
    const scroller = scrollRef.current;
    if (!d?.active || !scroller) return;
    const r = scroller.getBoundingClientRect();
    const edge = 64;
    const v = d.y < r.top + edge ? -(r.top + edge - d.y) / 4 : d.y > r.bottom - edge ? (d.y - (r.bottom - edge)) / 4 : 0;
    if (v) {
      scroller.scrollTop += Math.max(-16, Math.min(16, v));
      follow();
      aim();
    }
    d.raf = requestAnimationFrame(() => handlers.current.tick());
  };
  // The window listeners are bound once; they reach this render's handlers here.
  const handlers = useRef({ tick, follow, aim });
  handlers.current = { tick, follow, aim };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      d.x = e.clientX;
      d.y = e.clientY;
      if (!d.armed) {
        // Before the press arms, drifting past the slop means the finger is scrolling the page.
        if (d.hold?.move(d.x, d.y) === 'cancelled') {
          drag.current = null;
          setPressed(null);
        }
        return;
      }
      if (!d.active) {
        if (Math.hypot(d.x - d.startX, d.y - d.startY) < 5) return;
        d.active = true;
        nodes.current.get(d.id)?.getAnimations().forEach((a) => a.cancel());
        document.body.style.cursor = 'grabbing';
        const box = byIdRef.current.get(d.id);
        setFrozen((f) => f ?? pinnedRef.current());
        if (box) setTarget({ id: d.id, x: box.x, y: box.y });
        d.raf = requestAnimationFrame(() => handlers.current.tick());
      }
      e.preventDefault();
      handlers.current.follow();
      handlers.current.aim();
    };
    const onUp = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      drag.current = null;
      d.hold?.cancel();
      setPressed(null);
      if (!d.active) return;
      cancelAnimationFrame(d.raf);
      document.body.style.cursor = '';
      // The click that ends a drag is not a click on what is under it.
      justDragged.current = true;
      setTimeout(() => (justDragged.current = false), 0);
      onPlaceRef.current(toSaveRef.current(boxesRef.current, d.id));
      setFrozen(null);
      setTarget(null);
      const el = nodes.current.get(d.id);
      if (!el) return;
      const current = el.style.transform;
      el.style.transform = '';
      if (!reducedMotion()) el.animate([{ transform: current }, { transform: 'none' }], { duration: 240, easing: EASE });
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    // A pointermove cannot stop the page from scrolling, a touchmove can. Only an armed finger does.
    const onTouchMove = (e: TouchEvent) => {
      if (drag.current?.armed && e.cancelable) e.preventDefault();
    };
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, []);

  const startDrag = (e: React.PointerEvent, id: WidgetId) => {
    if (!editing || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button:not([data-grip])')) return;
    const r = e.currentTarget.getBoundingClientRect();
    const d: Drag = { id, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, grabX: e.clientX - r.left, grabY: e.clientY - r.top, x: e.clientX, y: e.clientY, active: false, armed: !needsHold(e.pointerType), raf: 0 };
    if (!d.armed) {
      d.hold = startHold(e.clientX, e.clientY, () => {
        d.armed = true;
        setPressed(id);
      });
    }
    drag.current = d;
  };

  /** Left and Right move a column. Up and Down pass the next widget in the way, or move a step. */
  const keyMove = (e: React.KeyboardEvent, id: WidgetId) => {
    const box = byId.get(id);
    if (!box || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const sameCols = (b: Box) => b.id !== id && b.x < box.x + box.w && box.x < b.x + b.w;
    let spot: Spot = { x: box.x, y: box.y };
    if (e.key === 'ArrowLeft') spot = { ...spot, x: Math.max(0, box.x - 1) };
    if (e.key === 'ArrowRight') spot = { ...spot, x: Math.min(GRID_COLS - box.w, box.x + 1) };
    if (e.key === 'ArrowUp') {
      const above = boxes.filter((b) => sameCols(b) && b.y < box.y).sort((a, b) => b.y - a.y)[0];
      spot = { ...spot, y: above && above.y + above.h >= box.y - KEY_STEP ? above.y : Math.max(0, box.y - KEY_STEP) };
    }
    if (e.key === 'ArrowDown') {
      const below = boxes.filter((b) => sameCols(b) && b.y > box.y).sort((a, b) => a.y - b.y)[0];
      spot = { ...spot, y: below && below.y <= box.y + box.h + KEY_STEP ? below.y + 1 : box.y + KEY_STEP };
    }
    if (spot.x === box.x && spot.y === box.y) return;
    snapshot();
    const next = resolveLayout(pinned(layout, boxes), heights, narrow, { id, ...spot });
    onPlace(toSave(next, id));
    const at = next.find((b) => b.id === id)!;
    setAnnounce(`${WIDGETS[id].name}: column ${at.x + 1}, ${at.y === 0 ? 'top row' : `${Math.round((at.y * ROW) / 10) * 10} px from the top`}`);
  };

  // Focus must not fall to <body> when the widget it was on goes away.
  useEffect(() => {
    const r = refocus.current;
    if (!r || layout.some((w) => w.id === r.removed)) return;
    refocus.current = null;
    focusAfterRemoval(gridRef.current, r.to);
  }, [layout]);

  // Removing the last widget unmounts the grid for the empty state; focus goes to its "Add widget" then.
  useEffect(
    () => () => {
      if (refocus.current) queueMicrotask(() => focusAfterRemoval(null, null));
    },
    []
  );

  const lifted = target?.id ?? null;
  const ghost = lifted ? byId.get(lifted) : undefined;

  return (
    <div
      ref={gridRef}
      onClickCapture={(e) => {
        if (justDragged.current) {
          e.stopPropagation();
          e.preventDefault();
        }
      }}
      // While editing, a sideways drag moves a widget; it must not also open the phone's side drawer.
      data-no-swipe={editing || undefined}
      style={{ minHeight: (bottom + (frozen ? 60 : 0)) * ROW }}
      className="relative isolate grid auto-rows-[4px] grid-cols-12 gap-x-3 sm:gap-x-10"
    >
      {ghost && (
        <div aria-hidden="true" className="pointer-events-none relative" style={area(ghost)}>
          <div className="absolute -inset-x-3.5 -top-2.5 bottom-[22px] rounded-[14px] bg-primary/[0.06] shadow-[inset_0_0_0_1.5px_color-mix(in_oklab,var(--primary)_30%,transparent)] transition-[inset] duration-150" />
        </div>
      )}
      {layout.map((w) => {
        const box = byId.get(w.id);
        if (!box) return null;
        const isLifted = lifted === w.id && !!frozen;
        return (
          <div
            key={w.id}
            data-widget={w.id}
            ref={(el) => {
              if (el) {
                nodes.current.set(w.id, el);
                if (el.lastElementChild) observer.current?.observe(el.lastElementChild);
              } else nodes.current.delete(w.id);
            }}
            onPointerDown={(e) => startDrag(e, w.id)}
            style={area(box)}
            className={cn(
              'group/wg relative isolate min-w-0 self-start',
              editing && 'cursor-grab [-webkit-touch-callout:none] [&_[data-home-action]]:invisible',
              pressed === w.id && !isLifted && 'motion-safe:scale-[1.02]',
              'transition-[scale] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
              isLifted && 'z-20 cursor-grabbing'
            )}
          >
            {/* A soft plate behind each widget while editing. It sits outside the widget's box, so
                nothing inside moves when edit mode starts. */}
            <div
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute -inset-x-3.5 -top-2.5 bottom-[22px] -z-10 rounded-[14px] transition-[opacity,background-color,box-shadow] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                !editing && 'opacity-0',
                editing && 'bg-muted/70 opacity-100 shadow-[0_0_0_1px_var(--border)] group-hover/wg:bg-muted group-focus-within/wg:bg-muted',
                isLifted && 'bg-card shadow-[0_0_0_1px_var(--border),0_18px_40px_-12px_rgb(16_24_64/0.22)]'
              )}
            />
            {editing && (
              <HomeWidgetToolbar
                widget={w}
                lifted={isLifted}
                onGripKey={(e) => keyMove(e, w.id)}
                onResize={(size) => {
                  snapshot();
                  onResize(w.id, size);
                }}
                onRemove={() => {
                  snapshot();
                  refocus.current = { removed: w.id, to: neighbourOf(boxes, w.id) };
                  onRemove(w.id);
                }}
              />
            )}
            <div inert={editing} className={cn('min-w-0 pb-8', editing && 'select-none')}>
              {renderWidget(w)}
            </div>
          </div>
        );
      })}
      <p aria-live="polite" className="sr-only">
        {announce}
      </p>
    </div>
  );
};
