/* What the overlay draws over the boxes: the frame of the selection, its handles, the guides and the drawn box. */
import type { CSSProperties } from 'react';
import { cn } from '../../../../lib/cn';
import type { Frame } from '../deck';
import { lineEnds } from './drag';
import { bounds, center, turned, union, type GuideLine, type Point } from './geometry';
import { HANDLES, type Handle, type Item } from './transform';

export interface Shown extends Item {
  line: boolean;
}

/** A frame of the page in CSS pixels on screen. */
export function place([x, y, w, h]: Frame, rot: number, css: (emu: number) => number, atLeast = 0): CSSProperties {
  const [width, height] = [Math.max(css(w), atLeast), Math.max(css(h), atLeast)];
  return { left: css(x + w / 2) - width / 2, top: css(y + h / 2) - height / 2, width, height, transform: rot ? `rotate(${rot / 60_000}deg)` : undefined };
}

const CURSORS = ['ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize'];
/** Below this side on screen the middle handle would cover the corners. */
const SHORT = 72;
/** From the top of a box to the handle that turns it. */
const STEM = 24;

function Dot({ name, at: [x, y], css, cursor, round }: { name: string; at: Point; css: (emu: number) => number; cursor: string; round: boolean }) {
  return (
    <div
      data-handle={name}
      aria-hidden
      className="absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center pointer-coarse:size-10"
      style={{ left: css(x), top: css(y), cursor, touchAction: 'none' }}
    >
      <span className={cn('size-2.5 border border-primary bg-background', round ? 'rounded-full' : 'rounded-xs')} />
    </div>
  );
}

function Handles({ chosen, css, scale }: { chosen: readonly Shown[]; css: (emu: number) => number; scale: (px: number) => number }) {
  const [first] = chosen;
  if (chosen.length === 1 && first.line) {
    const [start, end] = lineEnds(first);
    return (
      <>
        <Dot name="start" at={start} css={css} cursor="move" round />
        <Dot name="end" at={end} css={css} cursor="move" round />
      </>
    );
  }
  const [frame, rot] = chosen.length === 1 ? [first.frame, first.rot] : [union(chosen.map((item) => bounds(item.frame, item.rot))), 0];
  const [cx, cy] = center(frame);
  const [, y, w, h] = frame;
  return (
    <>
      {(Object.keys(HANDLES) as Handle[]).map((handle) => {
        const [across, down] = HANDLES[handle];
        if ((!across && css(w) < SHORT) || (!down && css(h) < SHORT)) return null;
        const at = turned([cx + (across * w) / 2, cy + (down * h) / 2], [cx, cy], rot);
        const eighth = Math.round((Math.atan2(across, -down) * 180) / Math.PI + rot / 60_000) / 45;
        return <Dot key={handle} name={handle} at={at} css={css} cursor={CURSORS[((Math.round(eighth) % 4) + 4) % 4]} round={false} />;
      })}
      {chosen.some((item) => item.turns) && <Dot name="turn" at={turned([cx, y - scale(STEM)], [cx, cy], rot)} css={css} cursor="grab" round />}
    </>
  );
}

interface Props {
  chosen: readonly Shown[];
  lines: readonly GuideLine[];
  band: Frame | null;
  /** Of a length on the page to CSS pixels, and back. */
  css: (emu: number) => number;
  scale: (px: number) => number;
  movable: boolean;
  handles: boolean;
}

export function SelectionChrome({ chosen, lines, band, css, scale, movable, handles }: Props) {
  return (
    <>
      {chosen.map((item) => (
        <div
          key={item.id}
          data-frame={item.id}
          aria-hidden
          className={cn('absolute border-primary', item.line ? 'border-0' : 'border', movable && 'cursor-move')}
          style={{ ...place(item.frame, item.rot, css, 24), touchAction: movable ? 'none' : undefined }}
        />
      ))}
      {chosen.length > 1 && (
        <div aria-hidden className="pointer-events-none absolute border border-dashed border-primary" style={place(union(chosen.map((item) => bounds(item.frame, item.rot))), 0, css)} />
      )}
      {handles && chosen.length > 0 && <Handles chosen={chosen} css={css} scale={scale} />}
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible text-primary">
        {lines.map((line, i) => (
          <line
            key={i}
            data-guide
            x1={css(line.x1)}
            y1={css(line.y1)}
            x2={css(line.x2)}
            y2={css(line.y2)}
            stroke="currentColor"
            strokeDasharray={line.gap ? '4 3' : undefined}
          />
        ))}
      </svg>
      {band && <div data-band aria-hidden className="pointer-events-none absolute border border-primary bg-primary/10" style={place(band, 0, css)} />}
    </>
  );
}
