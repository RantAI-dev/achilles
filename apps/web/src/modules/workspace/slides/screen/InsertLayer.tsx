/* Lies over the slide while a box is about to be drawn. */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { pagePoint, type Point } from '../edit/geometry';
import { EMU_PER_PX } from '../stage/units';
import { drawn, usualAt, type Drawn, type Tool } from './insert';

/** CSS pixels a pointer moves before a press is a drag. */
const DRAG = 4;

export function InsertLayer({ tool, scale, onDraw, onLeave }: { tool: Tool; scale: number; onDraw: (box: Drawn) => void; onLeave: () => void }) {
  const from = useRef<{ client: Point; page: Point } | null>(null);
  const [preview, setPreview] = useState<Drawn | null>(null);

  useEffect(() => {
    const leave = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onLeave();
    };
    document.addEventListener('keydown', leave, true);
    return () => document.removeEventListener('keydown', leave, true);
  }, [onLeave]);

  const at = (event: PointerEvent) => pagePoint([event.clientX, event.clientY], event.currentTarget.getBoundingClientRect(), scale);
  const moved = (event: PointerEvent) =>
    !!from.current && Math.hypot(event.clientX - from.current.client[0], event.clientY - from.current.client[1]) >= DRAG;
  const css = (emu: number) => (emu / EMU_PER_PX) * scale;

  return (
    <div
      data-insert=""
      className="absolute inset-0 cursor-crosshair touch-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        from.current = { client: [event.clientX, event.clientY], page: at(event) };
      }}
      onPointerMove={(event) => {
        if (from.current && moved(event)) setPreview(drawn(tool, from.current.page, at(event)));
      }}
      onPointerUp={(event) => {
        const start = from.current;
        if (!start) return;
        const box = moved(event) ? drawn(tool, start.page, at(event)) : usualAt(tool, start.page);
        from.current = null;
        setPreview(null);
        onDraw(box);
      }}
      onPointerCancel={() => {
        from.current = null;
        setPreview(null);
      }}
    >
      {preview && (
        <div
          className="absolute border border-dashed border-primary"
          style={{ left: css(preview.frame[0]), top: css(preview.frame[1]), width: css(preview.frame[2]), height: css(preview.frame[3]) }}
        />
      )}
    </div>
  );
}
