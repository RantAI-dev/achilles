import type React from 'react';
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { registerStoreReset } from '../../store/resetRegistry';
import type { HourScale } from './hourScale';

/** A drag snaps to quarter hours, as in Notion Calendar and Google Calendar. */
export const DRAG_STEP = 0.25;
/** Less movement than this is a click, which keeps its one-hour draft. */
const DRAG_THRESHOLD_PX = 4;
/** Near the top or bottom of the grid by this much, the grid scrolls on its own. */
const EDGE_PX = 40;
const MAX_SCROLL_PX = 14;

/** The draft still being dragged out: its block shows, its form waits for the release. */
export const useDraggingDraft = create<{ id: number | null }>(() => ({ id: null }));
registerStoreReset(() => useDraggingDraft.setState({ id: null }));

interface Drag {
  id: number;
  date: string;
  column: HTMLElement;
  /** The quarter hour the press landed in: the range always covers it. */
  anchor: number;
  y0: number;
  lastY: number;
  moved: boolean;
  frame: number;
}

/**
 * The range between the pressed quarter hour and the pointer. Upward, the range ends after the
 * pressed quarter; downward, it starts at it. Never shorter than one quarter.
 */
export function rangeFrom(anchor: number, hour: number, maxHour = 24): { startHour: number; endHour: number } {
  const at = Math.round(hour / DRAG_STEP) * DRAG_STEP;
  if (at <= anchor) return { startHour: at, endHour: Math.min(maxHour, anchor + DRAG_STEP) };
  return { startHour: anchor, endHour: Math.min(maxHour, Math.max(at, anchor + DRAG_STEP)) };
}

/**
 * Press and drag on empty slots to draft a range, then the quick create form opens on release. A
 * press that does not move stays a click. Escape while dragging drops it. Mouse and pen only: on a
 * touch screen the same move scrolls the grid.
 */
export function useRangeDrag(scale: HourScale) {
  const dragEnded = useRef(false);
  const scaleRef = useRef(scale);
  const stop = useRef<() => void>(() => {});

  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);
  useEffect(() => () => stop.current(), []);

  // The click a release leaves behind comes before any new press or key; one after that is the user's own.
  const markDragEnded = () => {
    dragEnded.current = true;
    const clear = () => {
      dragEnded.current = false;
      window.removeEventListener('pointerdown', clear, true);
      window.removeEventListener('keydown', clear, true);
    };
    window.addEventListener('pointerdown', clear, true);
    window.addEventListener('keydown', clear, true);
  };

  const place = (d: Drag) => {
    const s = scaleRef.current;
    const hour = s.hourAt(d.lastY - d.column.getBoundingClientRect().top);
    const range = rangeFrom(d.anchor, hour, s.late ? s.late.from : 24);
    const current = useCalendarUiStore.getState().quickDraft;
    if (current?.id === d.id && current.startHour === range.startHour && current.endHour === range.endHour) return;
    useDraggingDraft.setState({ id: d.id });
    useCalendarUiStore.getState().setQuickDraft({ id: d.id, date: d.date, ...range, title: '', layer: 'personal' });
  };

  // While the pointer sits near an edge of the scroll area, keep scrolling and keep the range on it.
  // Only toward the edge the drag is heading for: a press just under the header that moves down
  // must not scroll the grid up.
  const edgeScroll = (d: Drag) => {
    const scroller = d.column.closest<HTMLElement>('[data-calendar-scroll]');
    if (scroller) {
      const box = scroller.getBoundingClientRect();
      const top = scroller.querySelector('[data-sticky-header]')?.getBoundingClientRect().bottom ?? box.top;
      const speed = (depth: number) => Math.ceil(Math.min(1, depth / EDGE_PX) * MAX_SCROLL_PX);
      const step =
        d.lastY < d.y0 && d.lastY < top + EDGE_PX ? -speed(top + EDGE_PX - d.lastY)
        : d.lastY > d.y0 && d.lastY > box.bottom - EDGE_PX ? speed(d.lastY - box.bottom + EDGE_PX)
        : 0;
      if (step !== 0) {
        scroller.scrollTop += step;
        place(d);
      }
    }
    d.frame = requestAnimationFrame(() => edgeScroll(d));
  };

  const onPointerDown = (e: React.PointerEvent<HTMLElement>, date: string) => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const column = e.currentTarget.parentElement;
    if (!column) return;
    const hour = scale.hourAt(e.clientY - column.getBoundingClientRect().top);
    const d: Drag = {
      id: Date.now(),
      date,
      column,
      anchor: Math.floor(hour / DRAG_STEP) * DRAG_STEP,
      y0: e.clientY,
      lastY: e.clientY,
      moved: false,
      frame: 0,
    };

    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      cancelAnimationFrame(d.frame);
      document.documentElement.style.removeProperty('user-select');
      if (useDraggingDraft.getState().id === d.id) useDraggingDraft.setState({ id: null });
      stop.current = () => {};
    };
    const move = (ev: PointerEvent) => {
      d.lastY = ev.clientY;
      if (!d.moved) {
        if (Math.abs(ev.clientY - d.y0) < DRAG_THRESHOLD_PX) return;
        d.moved = true;
        document.documentElement.style.setProperty('user-select', 'none');
        window.getSelection()?.removeAllRanges();
        d.frame = requestAnimationFrame(() => edgeScroll(d));
      }
      place(d);
    };
    // Ending the drag clears useDraggingDraft, which opens the form beside the block.
    const up = () => {
      // The click that follows this release lands on a slot; it must not start a new draft.
      if (d.moved) markDragEnded();
      end();
    };
    const cancel = () => {
      if (d.moved) {
        markDragEnded();
        if (useCalendarUiStore.getState().quickDraft?.id === d.id) useCalendarUiStore.getState().setQuickDraft(null);
      }
      end();
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !d.moved) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (useCalendarUiStore.getState().quickDraft?.id === d.id) useCalendarUiStore.getState().setQuickDraft(null);
      // The button is still down: its release must not draft anything.
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.addEventListener('pointerup', () => cancel(), { once: true });
      cancelAnimationFrame(d.frame);
      document.documentElement.style.removeProperty('user-select');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    stop.current = end;
  };

  /** True once for the click a finished drag leaves behind; the slot then ignores it. */
  const takeDragClick = () => {
    const left = dragEnded.current;
    dragEnded.current = false;
    return left;
  };

  return { onPointerDown, takeDragClick };
}
