import type { CSSProperties } from 'react';
import type { Fill, TableBox } from '../deck';
import { cssColor } from './css';
import type { SourceOf } from './pictures';
import { boxLabel } from './labels';
import { tableEdges, type Edge } from './tableEdges';
import { cssString } from './textStyle';
import { Paragraphs, TextColumn, type Written } from './TextBody';
import { px, ratio, round } from './units';

function background(fill: Fill, sourceOf: SourceOf): CSSProperties | null {
  if (fill.type === 'none') return null;
  if (fill.type === 'solid') return { backgroundColor: cssColor(fill.color) };
  if (fill.type === 'gradient') {
    const stops = fill.stops.map(([place, color]) => `${cssColor(color)} ${round(ratio(place) * 100)}%`);
    // CSS counts from upwards, the deck from left to right.
    return { backgroundImage: `linear-gradient(${round(fill.angle / 60_000 + 90)}deg, ${stops.join(', ')})` };
  }
  const source = sourceOf(fill.image);
  if (!fill.image || typeof source === 'string') return { backgroundColor: 'var(--muted)' };
  const tile = `${fill.image.width}px ${fill.image.height}px`;
  return {
    backgroundImage: `url(${cssString(source.url)})`,
    backgroundSize: fill.mode === 'tile' ? tile : fill.mode === 'cover' ? 'cover' : '100% 100%',
    backgroundPosition: fill.mode === 'cover' ? 'center' : '0 0',
    backgroundRepeat: fill.mode === 'tile' ? 'repeat' : 'no-repeat',
    opacity: fill.alpha < 100_000 ? ratio(fill.alpha) : undefined,
  };
}

/** A layer of its own, so a see-through picture does not fade the words over it. */
function FillLayer({ fill, sourceOf }: { fill: Fill; sourceOf: SourceOf }) {
  const style = background(fill, sourceOf);
  return style && <div data-fill="" aria-hidden="true" style={{ position: 'absolute', inset: 0, ...style }} />;
}

const DASH: Record<Edge['stroke']['dash'], string> = { solid: 'solid', dash: 'dashed', dot: 'dotted', dashDot: 'dashed', longDash: 'dashed' };

function Border({ edge, lines }: { edge: Edge; lines: number }) {
  const { across, line, at, stroke } = edge;
  // The last grid line has no track after it, so its border hangs from the end of the one before.
  const last = line >= lines;
  const track = last ? lines : line + 1;
  const border = `${round(px(stroke.width)) || 1}px ${DASH[stroke.dash]} ${cssColor(stroke.color)}`;
  const shift = last ? '50%' : '-50%';
  return (
    <div
      data-edge=""
      aria-hidden="true"
      style={
        across
          ? { gridRow: track, gridColumn: at + 1, alignSelf: last ? 'end' : 'start', height: 0, borderTop: border, transform: `translateY(${shift})` }
          : { gridRow: at + 1, gridColumn: track, justifySelf: last ? 'end' : 'start', width: 0, borderLeft: border, transform: `translateX(${shift})` }
      }
    />
  );
}

export function TableView({ element, sourceOf, number, live }: Written & { element: TableBox; sourceOf: SourceOf }) {
  const { rows, cols, cells, headerRow } = element;
  return (
    <div
      role="table"
      aria-label={boxLabel(element)}
      style={{
        position: 'relative',
        display: 'grid',
        width: 'max-content',
        gridTemplateColumns: cols.map((col) => `${round(px(col.size))}px`).join(' '),
        // A row is at least its size and grows with its text.
        gridTemplateRows: rows.map((row) => `minmax(${round(px(row.size))}px, auto)`).join(' '),
      }}
    >
      <FillLayer fill={element.fill} sourceOf={sourceOf} />
      {rows.map((row, r) => (
        <div key={row.id} role="row" aria-rowindex={r + 1} style={{ display: 'contents' }}>
          {cells
            .filter((cell) => cell.row === r)
            .sort((a, b) => a.col - b.col)
            .map((cell) => (
              <div
                key={cell.col}
                role={headerRow && r === 0 ? 'columnheader' : 'cell'}
                aria-colindex={cell.col + 1}
                aria-rowspan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                aria-colspan={cell.colSpan > 1 ? cell.colSpan : undefined}
                style={{ position: 'relative', gridRow: `${r + 1} / span ${cell.rowSpan}`, gridColumn: `${cell.col + 1} / span ${cell.colSpan}` }}
              >
                <FillLayer fill={cell.fill} sourceOf={sourceOf} />
                <div style={{ position: 'relative', height: '100%' }}>
                  <TextColumn inset={cell.inset} vAlign={cell.vAlign}>
                    {cell.bodies.map((body, i) => (
                      <Paragraphs key={body.key ?? i} paragraphs={body.paragraphs} number={number} live={live} />
                    ))}
                  </TextColumn>
                </div>
              </div>
            ))}
        </div>
      ))}
      {tableEdges(cells).map((edge) => (
        <Border key={`${edge.across} ${edge.line} ${edge.at}`} edge={edge} lines={edge.across ? rows.length : cols.length} />
      ))}
    </div>
  );
}
