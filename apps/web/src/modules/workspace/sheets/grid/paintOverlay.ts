/** What lies over the cells: peers, the selection, the headers, frozen edges and name tags. */
import { columnName } from './columnName';
import { boxOf, fill, type Brush, type Pane } from './paintCells';
import { shownColor } from './readable';
import { growToMerges, sameArea } from './selection';
import type { Area, GridPeer, GridSelection } from './types';
import { areaRect, shown, startOf, type Rect } from './viewport';

function frame(brush: Brush, color: string, box: Rect, width: number): void {
  const x = box.x - 1;
  const y = box.y - 1;
  const w = box.width + 1;
  const h = box.height + 1;
  fill(brush, color, x, y, w, width);
  fill(brush, color, x, y + h - width, w, width);
  fill(brush, color, x, y, width, h);
  fill(brush, color, x + w - width, y, width, h);
}

export const peerColor = (brush: Brush, peer: GridPeer): string =>
  brush.theme.peers[Math.abs(peer.tone) % brush.theme.peers.length];

export function paintPeers(brush: Brush, pane: Pane, peers: readonly GridPeer[]): void {
  for (const peer of peers) {
    if (areaRect(brush.view, peer.area)) frame(brush, peerColor(brush, peer), boxOf(brush, pane, peer.area), 2);
  }
}

export function paintSelection(brush: Brush, pane: Pane, { active, area }: GridSelection, point: Area | null): void {
  const { ctx, theme, source } = brush;
  const activeArea = growToMerges({ top: active.row, bottom: active.row, left: active.col, right: active.col }, source.merges);
  const outer = boxOf(brush, pane, area);
  if (!sameArea(area, activeArea)) {
    const inner = boxOf(brush, pane, activeArea);
    const bottom = inner.y + inner.height;
    const right = inner.x + inner.width;
    ctx.globalAlpha = 0.08;
    // Four pieces around the active cell, which stays clear.
    fill(brush, theme.accent, outer.x, outer.y, outer.width, inner.y - outer.y);
    fill(brush, theme.accent, outer.x, bottom, outer.width, outer.y + outer.height - bottom);
    fill(brush, theme.accent, outer.x, inner.y, inner.x - outer.x, inner.height);
    fill(brush, theme.accent, right, inner.y, outer.x + outer.width - right, inner.height);
    ctx.globalAlpha = 1;
    frame(brush, theme.accent, inner, 1);
  }
  frame(brush, theme.accent, outer, 2);
  if (!point) return;
  const box = boxOf(brush, pane, point);
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 3]);
  ctx.strokeRect(box.x, box.y, box.width - 1, box.height - 1);
  ctx.setLineDash([]);
}

export function paintHeaders(brush: Brush, { area, whole }: GridSelection): void {
  const { view, theme, ctx, hair, snap } = brush;
  const label = (text: string, box: Rect, marked: boolean, full: boolean) => {
    const background = full ? theme.accent : marked ? theme.headerMarked : null;
    if (background) fill(brush, background, box.x, box.y, box.width, box.height);
    fill(brush, theme.gridLine, snap(box.x + box.width) - hair, box.y, hair, box.height);
    fill(brush, theme.gridLine, box.x, snap(box.y + box.height) - hair, box.width, hair);
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.width, box.height);
    ctx.clip();
    ctx.font = `12px ${theme.font}`;
    ctx.fillStyle = full ? theme.background : marked ? theme.foreground : theme.headerText;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(text, snap(box.x + box.width / 2), snap(box.y + box.height / 2));
    ctx.restore();
  };
  const strip = (name: 'row' | 'col') => {
    const header = name === 'row'
      ? { x: 0, y: view.headerHeight, width: view.headerWidth, height: view.height - view.headerHeight }
      : { x: view.headerWidth, y: 0, width: view.width - view.headerWidth, height: view.headerHeight };
    fill(brush, theme.headerBackground, header.x, header.y, header.width, header.height);
    const axis = name === 'row' ? view.rows : view.cols;
    const frozenEnd = name === 'row' ? view.headerHeight + view.frozenHeight : view.headerWidth + view.frozenWidth;
    const { frozen, scrolled } = shown(view, name);
    const [low, high] = name === 'row' ? [area.top, area.bottom] : [area.left, area.right];
    const full = whole === 'all' || whole === (name === 'row' ? 'rows' : 'cols');
    const draw = (indices: number[], from: number) => {
      ctx.save();
      ctx.beginPath();
      if (name === 'row') ctx.rect(0, from, view.headerWidth, view.height - from);
      else ctx.rect(from, 0, view.width - from, view.headerHeight);
      ctx.clip();
      for (const index of indices) {
        const start = startOf(view, name, index);
        const size = axis.sizeOf(index);
        const box = name === 'row'
          ? { x: 0, y: start, width: view.headerWidth, height: size }
          : { x: start, y: 0, width: size, height: view.headerHeight };
        const marked = index >= low && index <= high;
        label(name === 'row' ? String(index) : columnName(index), box, marked, marked && full);
      }
      ctx.restore();
    };
    draw(frozen, name === 'row' ? view.headerHeight : view.headerWidth);
    draw(scrolled, frozenEnd);
  };
  strip('col');
  strip('row');
  const corner = { x: 0, y: 0, width: view.headerWidth, height: view.headerHeight };
  fill(brush, theme.headerBackground, corner.x, corner.y, corner.width, corner.height);
  fill(brush, theme.gridLine, corner.width - hair, 0, hair, corner.height);
  fill(brush, theme.gridLine, 0, corner.height - hair, corner.width, hair);
  if (view.frozenCols) fill(brush, theme.frozenLine, snap(view.headerWidth + view.frozenWidth) - hair, 0, hair, view.height);
  if (view.frozenRows) fill(brush, theme.frozenLine, 0, snap(view.headerHeight + view.frozenHeight) - hair, view.width, hair);
}

export function paintTags(brush: Brush, peers: readonly GridPeer[], tags: ReadonlySet<string>): void {
  const { view, theme, ctx } = brush;
  const height = 16;
  for (const peer of peers) {
    if (!tags.has(peer.id)) continue;
    const at = areaRect(view, { top: peer.active.row, bottom: peer.active.row, left: peer.active.col, right: peer.active.col });
    if (!at) continue;
    const font = `11px ${theme.font}`;
    const width = brush.measure(font, peer.name) + 8;
    const x = Math.max(view.headerWidth, Math.min(at.x, view.width - width));
    // Above the cell, or below it when the header is in the way.
    const y = at.y - height >= view.headerHeight ? at.y - height : at.y + at.height;
    const color = peerColor(brush, peer);
    fill(brush, color, x, y, width, height);
    ctx.font = font;
    ctx.fillStyle = shownColor(undefined, color, theme);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(peer.name, x + 4, y + height / 2);
  }
}
