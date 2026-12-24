/** One frame of the grid. Cells are read once each, and only for what is in view. */
import { paintHandle } from './fillHandle';
import { paintFilterButtons } from './filterButtons';
import { fill, OVERFLOW_REACH, paintCells, type Brush, type Pane } from './paintCells';
import { paintHeaders, paintPeers, paintSelection, paintTags } from './paintOverlay';
import type { Measure } from './paintText';
import type { GridTheme } from './theme';
import type { Area, GridCell, GridFilter, GridPeer, GridSelection, GridSource, PaintContext } from './types';
import { shown, type View } from './viewport';

export { OVERFLOW_REACH };

export interface Scene {
  view: View;
  source: GridSource;
  theme: GridTheme;
  dpr: number;
  selection: GridSelection;
  peers: readonly GridPeer[];
  /** Peers whose name shows. */
  tags: ReadonlySet<string>;
  /** The reference being pointed at for a formula. */
  pointArea: Area | null;
  /** The line a header edge is being dragged to. */
  guide: { axis: 'row' | 'col'; at: number } | null;
  /** The area whose corner carries the fill handle. */
  handle?: Area | null;
  filter?: GridFilter;
}

function panes(view: View): Pane[] {
  const rows = shown(view, 'row');
  const cols = shown(view, 'col');
  const edgeX = view.headerWidth + view.frozenWidth;
  const edgeY = view.headerHeight + view.frozenHeight;
  const down = [
    { rows: rows.frozen, y: view.headerHeight, height: view.frozenHeight, scrollY: 0 },
    { rows: rows.scrolled, y: edgeY, height: view.height - edgeY, scrollY: view.scrollY },
  ];
  const across = [
    { cols: cols.frozen, x: view.headerWidth, width: view.frozenWidth, scrollX: 0, minCol: 1, maxCol: view.frozenCols },
    { cols: cols.scrolled, x: edgeX, width: view.width - edgeX, scrollX: view.scrollX, minCol: view.frozenCols + 1, maxCol: view.cols.count },
  ];
  return down.flatMap((row) =>
    across
      .filter((col) => row.rows.length && col.cols.length)
      .map((col) => ({ ...row, ...col, clip: { x: col.x, y: row.y, width: col.width, height: row.height } })),
  );
}

export function paint(ctx: PaintContext, scene: Scene, measure: Measure): void {
  const { view, source, theme, dpr } = scene;
  const cells = new Map<number, GridCell | null>();
  const snap = (value: number) => Math.round(value * dpr) / dpr;
  const brush: Brush = {
    ctx,
    view,
    theme,
    source,
    measure,
    snap,
    filter: scene.filter,
    hair: Math.max(1, Math.round(dpr)) / dpr,
    read(row, col) {
      const key = row * (view.cols.count + 1) + col;
      let cell = cells.get(key);
      if (cell === undefined) {
        cell = source.cell(row, col);
        cells.set(key, cell);
      }
      return cell;
    },
  };
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  fill(brush, theme.background, 0, 0, view.width, view.height);
  for (const pane of panes(view)) {
    const { x, y, width, height } = pane.clip;
    ctx.save();
    ctx.beginPath();
    ctx.rect(snap(x), snap(y), snap(width), snap(height));
    ctx.clip();
    paintCells(brush, pane);
    if (scene.filter) paintFilterButtons(brush, pane, scene.filter);
    paintPeers(brush, pane, scene.peers);
    paintSelection(brush, pane, scene.selection, scene.pointArea);
    ctx.restore();
  }
  paintHeaders(brush, scene.selection);
  if (scene.handle) paintHandle(brush, scene.handle);
  paintTags(brush, scene.peers, scene.tags);
  if (!scene.guide) return;
  const { axis, at } = scene.guide;
  if (axis === 'col') fill(brush, theme.accent, at, 0, brush.hair, view.height);
  else fill(brush, theme.accent, 0, at, view.width, brush.hair);
}
