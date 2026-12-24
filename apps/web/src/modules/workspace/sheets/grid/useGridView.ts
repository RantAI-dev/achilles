/** The view onto the sheet: size, scrolling, theme, and the one frame in which all of it is drawn. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';
import { buildAxis } from './axisGeometry';
import { paint, type Scene } from './paint';
import { createMeasure, type Measure } from './paintText';
import { offsetFor, scrollFor, spacerLength } from './scrollMap';
import type { SheetModel } from './selection';
import { readTheme, type GridTheme } from './theme';
import type { Area, PaintContext, Pos, SheetGridProps } from './types';
import { useLatest } from './useLatest';
import { areaRect, HEADER_HEIGHT, makeView, revealOffsets, type Rect, type View } from './viewport';

/** How long after the last change the parts that are not drawn each frame catch up. */
const SETTLE = 120;

export type SceneExtras = Pick<Scene, 'tags' | 'pointArea' | 'guide' | 'handle'>;

export interface DrawHooks {
  extras(): SceneExtras;
  /** Places what lies over the canvas, after it is drawn. */
  place(view: View, theme: GridTheme, measure: Measure): void;
}

export interface GridRefs {
  root: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  canvas: RefObject<HTMLCanvasElement | null>;
}

export function useGridView(props: SheetGridProps, refs: GridRefs, hooks: RefObject<DrawHooks>) {
  const latest = useLatest(props);
  const { source } = props;
  const [layout, relayout] = useReducer((n: number) => n + 1, 0);
  const [settled, setSettled] = useState(0);
  const [size, setSize] = useState({ width: 0, height: 0 });

  // `layout` stands for everything about the source's shape that changed in place.
  const axes = useMemo(
    () => ({
      rows: buildAxis(source.rowCount, (row) => source.rowSize(row)),
      cols: buildAxis(source.colCount, (col) => source.colSize(col)),
    }),
    [source, layout],
  );

  const state = useRef({
    axes,
    size,
    offset: { x: 0, y: 0 },
    /** The scroll position that stands for `offset`, to tell the user's scrolling from our own. */
    scroll: { left: 0, top: 0 },
    frame: 0,
    settle: 0,
    dpr: 1,
    theme: null as GridTheme | null,
    context: null as PaintContext | null,
    measure: null as Measure | null,
  });
  state.current.axes = axes;
  state.current.size = size;

  const viewNow = useCallback((): View => {
    const { axes: now, size: box, offset } = state.current;
    const { source: sheet } = latest.current;
    return makeView({
      ...box,
      ...now,
      frozenRows: sheet.frozenRows,
      frozenCols: sheet.frozenCols,
      scrollX: offset.x,
      scrollY: offset.y,
    });
  }, [latest]);

  const draw = useCallback(() => {
    const canvas = refs.canvas.current;
    const now = state.current;
    if (!canvas || !now.theme) return;
    const view = viewNow();
    const sheet = latest.current;
    if (!now.context) {
      now.context = sheet.surface?.context ? sheet.surface.context(canvas) : canvas.getContext('2d');
      now.measure = null;
    }
    const { context, theme, dpr } = now;
    if (!context) return;
    now.measure ??= createMeasure(context);
    const width = Math.round(view.width * dpr);
    const height = Math.round(view.height * dpr);
    // Setting a size clears the canvas, so only a changed one is set.
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    // One canvas pixel to one device pixel, else the browser resamples and blurs.
    canvas.style.width = `${width / dpr}px`;
    canvas.style.height = `${height / dpr}px`;
    paint(
      context,
      { view, source: sheet.source, theme, dpr, selection: sheet.selection, peers: sheet.peers, filter: sheet.filter, ...hooks.current.extras() },
      now.measure,
    );
    hooks.current.place(view, theme, now.measure);
  }, [hooks, latest, refs.canvas, viewNow]);

  const scheduleDraw = useCallback(() => {
    if (state.current.frame) return;
    state.current.frame = window.requestAnimationFrame(() => {
      state.current.frame = 0;
      draw();
    });
  }, [draw]);

  const settle = useCallback(() => {
    window.clearTimeout(state.current.settle);
    state.current.settle = window.setTimeout(() => setSettled((n) => n + 1), SETTLE);
  }, []);

  /** The scrollable length and the visible length of each direction. */
  const extents = useCallback(() => {
    const view = viewNow();
    return {
      x: { content: view.cols.total - view.frozenWidth, visible: view.width - view.headerWidth - view.frozenWidth },
      y: { content: view.rows.total - view.frozenHeight, visible: view.height - view.headerHeight - view.frozenHeight },
    };
  }, [viewNow]);

  const scrollToOffsets = useCallback(
    (x: number, y: number) => {
      const scroller = refs.scroller.current;
      if (!scroller) return;
      const { x: across, y: down } = extents();
      const clamp = (value: number, { content, visible }: { content: number; visible: number }) =>
        Math.min(Math.max(value, 0), Math.max(0, content - visible));
      const next = { x: clamp(x, across), y: clamp(y, down) };
      const { offset } = state.current;
      if (next.x === offset.x && next.y === offset.y) return;
      state.current.offset = next;
      scroller.scrollLeft = scrollFor(next.x, across.content, across.visible);
      scroller.scrollTop = scrollFor(next.y, down.content, down.visible);
      state.current.scroll = { left: scroller.scrollLeft, top: scroller.scrollTop };
      scheduleDraw();
      settle();
    },
    [extents, refs.scroller, scheduleDraw, settle],
  );

  const onScroll = useCallback(() => {
    const scroller = refs.scroller.current;
    if (!scroller) return;
    const { x: across, y: down } = extents();
    const { scroll, offset } = state.current;
    const { scrollLeft: left, scrollTop: top } = scroller;
    // A position we set ourselves keeps its exact offset, which a stretched scrollbar cannot express.
    if (Math.abs(left - scroll.left) >= 1) offset.x = offsetFor(left, across.content, across.visible);
    if (Math.abs(top - scroll.top) >= 1) offset.y = offsetFor(top, down.content, down.visible);
    state.current.scroll = { left, top };
    scheduleDraw();
    settle();
  }, [extents, refs.scroller, scheduleDraw, settle]);

  const reveal = useCallback(
    (pos: Pos) => {
      const view = viewNow();
      if (!view.width || !view.height) return;
      const next = revealOffsets(view, pos);
      scrollToOffsets(next.scrollX, next.scrollY);
    },
    [scrollToOffsets, viewNow],
  );

  const kept = useRef<{ row: number; past: number } | null>(null);
  const keepTopRow = useCallback(() => {
    const view = viewNow();
    const at = state.current.offset.y + view.frozenHeight;
    const row = view.rows.indexAt(at);
    kept.current = { row, past: at - view.rows.offsetOf(row) };
  }, [viewNow]);

  useLayoutEffect(() => {
    const held = kept.current;
    if (!held) return;
    kept.current = null;
    const view = viewNow();
    const row = view.rows.visible(held.row);
    const past = row === held.row ? held.past : 0;
    scrollToOffsets(state.current.offset.x, view.rows.offsetOf(row) + past - view.frozenHeight);
  }, [axes, scrollToOffsets, viewNow]);

  const scrollBy = useCallback(
    (x: number, y: number) => scrollToOffsets(state.current.offset.x + x, state.current.offset.y + y),
    [scrollToOffsets],
  );

  const rectOf = useCallback(
    (area: Area): DOMRect | null => {
      const rect = areaRect(viewNow(), area);
      const root = refs.root.current;
      if (!rect || !root) return null;
      const box = root.getBoundingClientRect();
      return new DOMRect(box.left + rect.x, box.top + rect.y, rect.width, rect.height);
    },
    [refs.root, viewNow],
  );

  /** A box of the view in client coordinates. */
  const clientBox = useCallback(
    ({ x, y, width, height }: Rect): DOMRect => {
      const box = refs.root.current?.getBoundingClientRect();
      return new DOMRect((box?.left ?? 0) + x, (box?.top ?? 0) + y, width, height);
    },
    [refs.root],
  );

  const sheet = useCallback((): SheetModel => {
    const { source: from } = latest.current;
    return {
      ...state.current.axes,
      merges: from.merges,
      frozenRows: from.frozenRows,
      frozenCols: from.frozenCols,
      text: (row, col) => from.cell(row, col)?.text ?? '',
      lastUsed: from.lastUsed?.bind(from),
    };
  }, [latest]);

  useLayoutEffect(
    () =>
      source.subscribe((change) => {
        if (change === 'layout') relayout();
        scheduleDraw();
        settle();
      }),
    [source, scheduleDraw, settle],
  );

  useLayoutEffect(() => {
    const scroller = refs.scroller.current;
    if (!scroller) return;
    const measureSize = () => {
      const next = latest.current.surface?.size?.(scroller) ?? { width: scroller.clientWidth, height: scroller.clientHeight };
      setSize((old) => (old.width === next.width && old.height === next.height ? old : next));
    };
    measureSize();
    const observer = new ResizeObserver(measureSize);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [latest, refs.scroller]);

  useLayoutEffect(() => {
    const root = refs.root.current;
    if (!root) return;
    const read = () => {
      state.current.theme = readTheme(root);
      scheduleDraw();
    };
    read();
    const observer = new MutationObserver(read);
    // The theme is switched by a class or an attribute on <html> (index.css).
    observer.observe(document.documentElement, { attributes: true });
    observer.observe(document.body, { attributes: true });
    return () => observer.disconnect();
  }, [refs.root, scheduleDraw]);

  useEffect(() => {
    let query: MediaQueryList | undefined;
    const watch = () => {
      query?.removeEventListener('change', watch);
      state.current.dpr = window.devicePixelRatio || 1;
      // A query matches one ratio only, so each change needs a new one.
      query = window.matchMedia(`(resolution: ${state.current.dpr}dppx)`);
      query.addEventListener('change', watch);
      scheduleDraw();
    };
    watch();
    // Widths measured before the web font arrived are those of the fallback.
    const fontsLoaded = () => {
      state.current.measure = null;
      scheduleDraw();
    };
    document.fonts?.addEventListener?.('loadingdone', fontsLoaded);
    return () => {
      query?.removeEventListener('change', watch);
      document.fonts?.removeEventListener?.('loadingdone', fontsLoaded);
    };
  }, [scheduleDraw]);

  useEffect(
    () => () => {
      window.cancelAnimationFrame(state.current.frame);
      window.clearTimeout(state.current.settle);
      state.current.frame = 0;
    },
    [],
  );

  useLayoutEffect(scheduleDraw);
  useEffect(settle, [settle, size, layout]);

  const frozenWidth = axes.cols.offsetOf(Math.min(source.frozenCols, source.colCount) + 1);
  const frozenHeight = axes.rows.offsetOf(Math.min(source.frozenRows, source.rowCount) + 1);
  const { headerWidth } = viewNow();
  /** The size of the element the scrollbars stand for. */
  const spacer = {
    width: headerWidth + frozenWidth + spacerLength(axes.cols.total - frozenWidth, size.width - headerWidth - frozenWidth),
    height:
      HEADER_HEIGHT + frozenHeight + spacerLength(axes.rows.total - frozenHeight, size.height - HEADER_HEIGHT - frozenHeight),
  };

  return { size, spacer, axes, settled, viewNow, sheet, scheduleDraw, reveal, keepTopRow, scrollBy, onScroll, rectOf, clientBox };
}

export type GridView = ReturnType<typeof useGridView>;
