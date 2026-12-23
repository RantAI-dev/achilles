/** The dashed frame around cells that are cut and not yet pasted. */
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import type { Area } from '../model/types';
import type { Controller } from '../screen/controller';

interface CutOutlineProps {
  controller: Controller;
  area: Area;
  /** What the frame is placed in. */
  within: RefObject<HTMLElement | null>;
}

export function CutOutline({ controller, area, within }: CutOutlineProps) {
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [, setMoved] = useState(0);

  // The grid draws on a canvas, so the place of a cell is asked for rather than read from the page.
  useLayoutEffect(() => {
    const rect = controller.grid?.rectOf(area);
    const base = within.current?.getBoundingClientRect();
    const next = rect && base ? { left: rect.x - base.x, top: rect.y - base.y, width: rect.width, height: rect.height } : null;
    if (JSON.stringify(next) !== JSON.stringify(box)) setBox(next);
  });

  useEffect(() => {
    const host = within.current;
    let frame = 0;
    // A frame later the grid has taken the new scroll position.
    const again = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setMoved((n) => n + 1));
    };
    host?.addEventListener('scroll', again, true);
    window.addEventListener('resize', again);
    return () => {
      cancelAnimationFrame(frame);
      host?.removeEventListener('scroll', again, true);
      window.removeEventListener('resize', again);
    };
  }, [within]);

  return box && <div data-cut-outline aria-hidden="true" className="pointer-events-none absolute border-2 border-dashed border-primary" style={box} />;
}
