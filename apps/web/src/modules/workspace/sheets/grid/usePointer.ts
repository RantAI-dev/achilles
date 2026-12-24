/** Mouse, pen and touch: selecting, pointing, resizing, the menu. */
import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent, type RefObject } from 'react';
import { filledArea, fillTarget, handleArea, holdKeys, overHandle } from './fillHandle';
import { filterButtonAt, filterButtonBox } from './filterButtons';
import { cellAt, hitTest, type Hit } from './hitTest';
import { anchorOf, areaOf, contains, growToMerges, sameArea, selectAll, selectCols, selectRange, selectRows } from './selection';
import type { Area, GridAxisName, GridSelection, GridSource, Pos, SheetGridProps } from './types';
import { isMac, type Editor } from './useEditor';
import type { GridView } from './useGridView';
import { along, startOf } from './viewport';

const LONG_PRESS = 500;
const DOUBLE_TAP = 400;
/** A finger that moved further than this is scrolling. */
const SLOP = 10;
const EDGE = 16;
const MIN_SIZE = 8;
const TICK = 30;

type Drag =
  | { kind: 'cells' | 'rows' | 'cols'; anchor: Pos; active: Pos; area: Area }
  | { kind: 'point'; anchor: Pos; area: Area }
  /** A filter button is held down; it reports where it is released. */
  | { kind: 'button'; col: number }
  /** The fill handle of the sheet `source`; `anchor` is the corner it was taken at. */
  | { kind: 'fill'; source: GridSource; anchor: Pos; release(): void }
  | {
      kind: 'resize';
      axis: GridAxisName;
      index: number;
      from: number;
      to: number;
      /** Where the resized row or column starts, and where the pointer is. */
      start: number;
      down: number;
      now: number;
      /** How far from the edge it was taken, so that the edge does not jump to the pointer. */
      grab: number;
    };

interface Touch {
  id: number;
  x: number;
  y: number;
  timer: number;
  /** The long press already opened the menu. */
  held: boolean;
}

export function usePointer(latest: RefObject<SheetGridProps>, view: GridView, editor: Editor) {
  const state = useRef({
    drag: null as Drag | null,
    touch: null as Touch | null,
    /** A menu from a long press: the browser's own menu event for it is dropped. */
    heldMenu: false,
    tap: { row: 0, col: 0, time: 0 },
    last: { x: 0, y: 0 },
    scrolling: 0,
    hover: null as Pos | null,
  });

  const stopScrolling = useCallback(() => {
    window.clearInterval(state.current.scrolling);
    state.current.scrolling = 0;
  }, []);

  useEffect(
    () => () => {
      stopScrolling();
      window.clearTimeout(state.current.touch?.timer);
      if (state.current.drag?.kind === 'fill') state.current.drag.release();
    },
    [stopScrolling],
  );

  const finish = useCallback(() => {
    stopScrolling();
    const drag = state.current.drag;
    state.current.drag = null;
    if (drag?.kind === 'fill') drag.release();
    return drag;
  }, [stopScrolling]);

  const dropFill = useCallback(() => {
    if (state.current.drag?.kind !== 'fill') return;
    finish();
    view.scheduleDraw();
  }, [finish, view]);

  /** The source and the target of a fill drag as the pointer and the sheet are now. */
  const filling = useCallback(() => {
    const { drag, last } = state.current;
    const source = handleArea(latest.current);
    if (drag?.kind !== 'fill' || !source || drag.source !== latest.current.source) return null;
    const target = fillTarget(view.viewNow(), source, last.x, last.y);
    return target && { source, target };
  }, [latest, view]);

  const outline = useCallback(() => {
    const now = filling();
    return now && filledArea(now.source, now.target);
  }, [filling]);

  const local = (event: MouseEvent) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  /** The selection a press on `hit` asks for. */
  const selectionAt = useCallback(
    (hit: Hit, extend: boolean): GridSelection => {
      const { source, selection } = latest.current;
      const sheet = view.sheet();
      const { anchor, active } = selection;
      if (hit.target === 'corner') return selectAll(sheet);
      if (hit.target === 'col') return selectCols(sheet, extend ? anchor.col : hit.col, hit.col);
      if (hit.target === 'row') return selectRows(sheet, extend ? anchor.row : hit.row, hit.row);
      const pos = { row: hit.row, col: hit.col };
      if (!extend) return selectRange(source.merges, pos, pos);
      return { active, anchor, area: growToMerges(areaOf(anchor, pos), source.merges), whole: null };
    },
    [latest, view],
  );

  /** The reference a press on `hit` points at. */
  const referenceAt = useCallback(
    (hit: Hit): { anchor: Pos; area: Area } => {
      const selection = selectionAt(hit, false);
      return { anchor: selection.anchor, area: selection.area };
    },
    [selectionAt],
  );

  /** The rows or columns a header edge resizes: the one, or all selected ones. */
  const resized = useCallback(
    (axis: GridAxisName, index: number) => {
      const { area, whole } = latest.current.selection;
      const [low, high] = axis === 'col' ? [area.left, area.right] : [area.top, area.bottom];
      const all = (whole === 'all' || whole === `${axis}s`) && index >= low && index <= high;
      return all ? { from: low, to: high } : { from: index, to: index };
    },
    [latest],
  );

  /** The column whose filter button is under the point, on a grid that reports them. */
  const buttonAt = useCallback(
    (x: number, y: number) => {
      const { filter, readOnly, pointing, edit } = latest.current;
      // A click that writes a reference goes to the cell.
      return filter && !readOnly && !(pointing && edit) ? filterButtonAt(view.viewNow(), filter, x, y) : null;
    },
    [latest, view],
  );

  /** Selects the header cell of a button. */
  const selectButton = useCallback(
    (col: number) => {
      const { source, filter, edit, onSelect, onEditCommit } = latest.current;
      if (edit) onEditCommit('stay');
      editor.focus();
      const pos = { row: filter!.row, col };
      onSelect(selectRange(source.merges, pos, pos));
    },
    [editor, latest],
  );

  const openButton = useCallback(
    (col: number) => {
      const { filter } = latest.current;
      const box = filter && filterButtonBox(view.viewNow(), filter.row, col);
      if (box) filter.open(col, view.clientBox(box));
    },
    [latest, view],
  );

  const moveDrag = useCallback(() => {
    const drag = state.current.drag;
    if (!drag || drag.kind === 'button') return;
    const now = view.viewNow();
    let { x, y } = state.current.last;
    if (drag.kind === 'fill') return view.scheduleDraw();
    if (drag.kind === 'resize') {
      drag.now = drag.axis === 'col' ? x : y;
      view.scheduleDraw();
      return;
    }
    // While scrolling back from the scrolled part, the frozen part is not yet where the pointer is.
    if (drag.anchor.col > now.frozenCols && now.scrollX > 0) x = Math.max(x, now.headerWidth + now.frozenWidth);
    if (drag.anchor.row > now.frozenRows && now.scrollY > 0) y = Math.max(y, now.headerHeight + now.frozenHeight);
    const to = cellAt(now, x, y);
    const { source, onPoint, onSelect } = latest.current;
    const sheet = view.sheet();
    let next: GridSelection;
    if (drag.kind === 'rows') next = selectRows(sheet, drag.anchor.row, to.row);
    else if (drag.kind === 'cols') next = selectCols(sheet, drag.anchor.col, to.col);
    else next = { active: drag.anchor, anchor: drag.anchor, area: growToMerges(areaOf(drag.anchor, to), source.merges), whole: null };
    if (sameArea(next.area, drag.area)) return;
    drag.area = next.area;
    if (drag.kind === 'point') {
      editor.pointAt({ anchor: drag.anchor, lead: to });
      onPoint(next.area, false);
      view.scheduleDraw();
    } else onSelect({ ...next, active: drag.active, anchor: drag.anchor });
  }, [editor, latest, view]);

  /** Scrolls while a drag is at or past an edge of the scrolled part. */
  const autoScroll = useCallback(() => {
    const speed = (name: GridAxisName, point: number, anchor: number) => {
      const { header, frozen, frozenSize, scroll, extent } = along(view.viewNow(), name);
      const step = (past: number) => Math.min(60, Math.max(8, past));
      if (point > extent - EDGE) return step(point - extent + EDGE);
      return scroll > 0 && anchor > frozen && point < header + frozenSize ? -step(header + frozenSize - point) : 0;
    };
    const delta = () => {
      const { drag, last } = state.current;
      if (!drag || drag.kind === 'resize' || drag.kind === 'button') return { x: 0, y: 0 };
      // A fill goes one way only, and so does its scrolling.
      const way = drag.kind === 'fill' ? filling()?.target.direction : undefined;
      if (drag.kind === 'fill' && !way) return { x: 0, y: 0 };
      const rowsOnly = drag.kind === 'rows' || way === 'up' || way === 'down';
      const colsOnly = drag.kind === 'cols' || way === 'left' || way === 'right';
      return {
        x: rowsOnly ? 0 : speed('col', last.x, drag.anchor.col),
        y: colsOnly ? 0 : speed('row', last.y, drag.anchor.row),
      };
    };
    const { x, y } = delta();
    if (!x && !y) return stopScrolling();
    if (state.current.scrolling) return;
    state.current.scrolling = window.setInterval(() => {
      const by = delta();
      view.scrollBy(by.x, by.y);
      moveDrag();
    }, TICK);
  }, [filling, moveDrag, stopScrolling, view]);

  const openMenu = useCallback(
    (event: { clientX: number; clientY: number }, x: number, y: number) => {
      const hit = hitTest(view.viewNow(), x, y);
      const { selection, edit, pointing, onEditCommit, onSelect, onMenu } = latest.current;
      if (pointing && edit) return;
      const { area, whole } = selection;
      const inside =
        hit.target === 'cell'
          ? contains(area, hit.row, hit.col)
          : hit.target === 'col'
            ? (whole === 'cols' || whole === 'all') && hit.col >= area.left && hit.col <= area.right
            : hit.target === 'row'
              ? (whole === 'rows' || whole === 'all') && hit.row >= area.top && hit.row <= area.bottom
              : whole === 'all';
      if (edit) onEditCommit('stay');
      editor.focus();
      if (!inside) onSelect(selectionAt(hit, false));
      onMenu({ x: event.clientX, y: event.clientY, target: hit.target === 'cell' ? 'cells' : hit.target });
    },
    [editor, latest, selectionAt, view],
  );

  const tap = useCallback(
    (x: number, y: number) => {
      const button = buttonAt(x, y);
      if (button !== null) {
        selectButton(button);
        return openButton(button);
      }
      const hit = hitTest(view.viewNow(), x, y);
      const { source, edit, pointing, readOnly, onPoint, onSelect, onEditCommit } = latest.current;
      if (pointing && edit) {
        const { anchor, area } = referenceAt(hit);
        editor.pointAt({ anchor, lead: anchor });
        onPoint(area, true);
        view.scheduleDraw();
        return;
      }
      if (edit) onEditCommit('stay');
      onSelect(selectionAt(hit, false));
      editor.focus();
      if (hit.target !== 'cell' || readOnly) return;
      const at = anchorOf(source.merges, hit);
      const before = state.current.tap;
      const again = before.row === at.row && before.col === at.col && Date.now() - before.time < DOUBLE_TAP;
      state.current.tap = { row: at.row, col: at.col, time: again ? 0 : Date.now() };
      if (again) editor.editCell({ row: at.row, col: at.col });
    },
    [buttonAt, editor, latest, openButton, referenceAt, selectButton, selectionAt, view],
  );

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const { edit, pointing, readOnly, onPoint, onSelect, onEditCommit } = latest.current;
      // A click in the visible editor places its caret.
      if (event.target instanceof HTMLTextAreaElement && edit) return;
      dropFill();
      const touch = event.pointerType === 'touch';
      editor.pointerDown(touch);
      state.current.heldMenu = false;
      const { x, y } = local(event);
      const spot = { clientX: event.clientX, clientY: event.clientY };
      if (touch) {
        window.clearTimeout(state.current.touch?.timer);
        const press: Touch = { id: event.pointerId, x, y, held: false, timer: 0 };
        press.timer = window.setTimeout(() => {
          press.held = true;
          state.current.heldMenu = true;
          openMenu(spot, x, y);
        }, LONG_PRESS);
        state.current.touch = press;
        return;
      }
      // Keeps the focus where it is: in the textarea, or in the formula bar while pointing.
      event.preventDefault();
      if (event.button !== 0) return;
      const now = view.viewNow();
      const hit = hitTest(now, x, y);
      state.current.last = { x, y };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const held = handleArea(latest.current);
      if (held && overHandle(now, held, x, y)) {
        editor.focus();
        latest.current.fill?.start(held);
        const anchor = { row: held.bottom, col: held.right };
        state.current.drag = { kind: 'fill', source: latest.current.source, anchor, release: holdKeys(dropFill) };
        return;
      }
      const button = buttonAt(x, y);
      if (button !== null) {
        selectButton(button);
        state.current.drag = { kind: 'button', col: button };
        return;
      }
      if (pointing && edit) {
        const { anchor, area } = referenceAt(hit);
        state.current.drag = { kind: 'point', anchor, area };
        editor.pointAt({ anchor, lead: anchor });
        onPoint(area, false);
        view.scheduleDraw();
        return;
      }
      if ((hit.target === 'col' || hit.target === 'row') && hit.resize && !readOnly) {
        // An edit stays open through a resize, and keeps the focus where it is typed.
        if (!edit) editor.focus();
        const axis = hit.target;
        const point = axis === 'col' ? x : y;
        const start = startOf(now, axis, hit.resize);
        const grab = point - start - along(now, axis).axis.sizeOf(hit.resize);
        const span = resized(axis, hit.resize);
        state.current.drag = { kind: 'resize', axis, index: hit.resize, ...span, start, down: point, now: point, grab };
        latest.current.onResizeStart?.(axis, span.from, span.to);
        return;
      }
      // The commit goes first: moving the focus off the formula bar may look like leaving it.
      if (edit) onEditCommit('stay');
      editor.focus();
      const next = selectionAt(hit, event.shiftKey);
      onSelect(next);
      if (hit.target === 'corner') return;
      const kind = hit.target === 'cell' ? 'cells' : hit.target === 'col' ? 'cols' : 'rows';
      state.current.drag = { kind, anchor: next.anchor, active: next.active, area: next.area };
    },
    [buttonAt, dropFill, editor, latest, openMenu, referenceAt, resized, selectButton, selectionAt, view],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const { x, y } = local(event);
      const press = state.current.touch;
      if (press?.id === event.pointerId) {
        if (Math.hypot(x - press.x, y - press.y) > SLOP) {
          window.clearTimeout(press.timer);
          state.current.touch = null;
        }
        return;
      }
      state.current.last = { x, y };
      if (state.current.drag) {
        moveDrag();
        autoScroll();
        return;
      }
      const hit = hitTest(view.viewNow(), x, y);
      const resize = (hit.target === 'col' || hit.target === 'row') && hit.resize && !latest.current.readOnly;
      const held = handleArea(latest.current);
      const handle = !!held && overHandle(view.viewNow(), held, x, y);
      const button = !handle && buttonAt(x, y) !== null;
      event.currentTarget.style.cursor = handle ? 'crosshair' : button ? 'pointer' : resize ? `${hit.target}-resize` : '';
      const hover = hit.target === 'cell' ? { row: hit.row, col: hit.col } : null;
      const before = state.current.hover;
      state.current.hover = hover;
      if (latest.current.peers.length && (before?.row !== hover?.row || before?.col !== hover?.col)) view.scheduleDraw();
    },
    [autoScroll, buttonAt, latest, moveDrag, view],
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const press = state.current.touch;
      if (press?.id === event.pointerId) {
        window.clearTimeout(press.timer);
        state.current.touch = null;
        if (!press.held) tap(press.x, press.y);
        return;
      }
      if (state.current.drag?.kind === 'fill') state.current.last = local(event);
      const filled = filling();
      const drag = finish();
      if (!drag) return;
      const { fill, onPoint, onResize } = latest.current;
      if (drag.kind === 'button') {
        const { x, y } = local(event);
        if (buttonAt(x, y) === drag.col) openButton(drag.col);
      }
      if (drag.kind === 'fill') {
        view.scheduleDraw();
        const counting = isMac() ? event.metaKey : event.ctrlKey;
        if (filled) fill?.drag(filled.target.direction, filled.target.to, counting);
      }
      if (drag.kind === 'point') onPoint(drag.area, true);
      if (drag.kind === 'resize') {
        view.scheduleDraw();
        if (drag.now !== drag.down) {
          onResize(drag.axis, drag.from, drag.to, Math.max(MIN_SIZE, Math.round(drag.now - drag.grab - drag.start)));
        }
      }
    },
    [buttonAt, filling, finish, latest, openButton, tap, view],
  );

  const onPointerCancel = useCallback(() => {
    window.clearTimeout(state.current.touch?.timer);
    state.current.touch = null;
    finish();
    view.scheduleDraw();
  }, [finish, view]);

  const onPointerLeave = useCallback(() => {
    if (!state.current.hover) return;
    state.current.hover = null;
    view.scheduleDraw();
  }, [view]);

  const onContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target instanceof HTMLTextAreaElement) {
        // The idle textarea lets the pointer through, so this one is from the Menu key, answered already.
        if (!latest.current.edit) event.preventDefault();
        return;
      }
      event.preventDefault();
      if (state.current.heldMenu) return;
      // Android sends this before our own long press timer ends.
      const press = state.current.touch;
      if (press) {
        window.clearTimeout(press.timer);
        press.held = true;
        state.current.heldMenu = true;
      }
      const { x, y } = local(event);
      dropFill();
      openMenu(event, x, y);
    },
    [dropFill, latest, openMenu],
  );

  const onDoubleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const { source, edit, pointing, readOnly, onAutoSize } = latest.current;
      // A double tap is handled with the taps.
      if (readOnly || editor.isTouch() || (edit && (pointing || event.target instanceof HTMLTextAreaElement))) return;
      const { x, y } = local(event);
      const held = handleArea(latest.current);
      if (held && overHandle(view.viewNow(), held, x, y)) return latest.current.fill?.down();
      if (buttonAt(x, y) !== null) return;
      const hit = hitTest(view.viewNow(), x, y);
      if (hit.target === 'col' || hit.target === 'row') {
        if (!hit.resize) return;
        const { from, to } = resized(hit.target, hit.resize);
        onAutoSize(hit.target, from, to);
      } else if (hit.target === 'cell') editor.editCell(anchorOf(source.merges, { row: hit.row, col: hit.col }));
    },
    [buttonAt, editor, latest, resized, view],
  );

  /** A tap's compatibility mouse events would take the focus off the textarea. */
  const onMouseDown = useCallback((event: MouseEvent) => {
    if (!(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
  }, []);

  const guide = useCallback(() => {
    const drag = state.current.drag;
    return drag?.kind === 'resize' ? { axis: drag.axis, at: drag.now - drag.grab } : null;
  }, []);

  const hovered = useCallback(() => state.current.hover, []);

  return {
    handlers: {
      onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onPointerLeave, onContextMenu, onDoubleClick, onMouseDown,
      onLostPointerCapture: dropFill,
    },
    guide,
    hovered,
    outline,
  };
}
