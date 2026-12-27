/** A short reason, shown under the cell it is about. */
import { useLayoutEffect, useRef } from 'react';
import type { SheetGridHandle } from '../grid/types';
import type { Pos } from '../grid/types';

export function Callout({ text, at, grid }: { text: string; at: Pos; grid: SheetGridHandle | null }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    const within = element?.offsetParent?.getBoundingClientRect();
    const cell = grid?.rectOf({ top: at.row, left: at.col, bottom: at.row, right: at.col });
    if (!element) return;
    element.style.left = `${cell ? Math.max(0, cell.left - (within?.left ?? 0)) : 8}px`;
    element.style.top = `${cell ? Math.max(0, cell.bottom - (within?.top ?? 0) + 4) : 8}px`;
  });
  return (
    <div ref={box} role="alert" className="absolute z-20 max-w-64 rounded-md border border-border bg-popover px-2 py-1 text-xs text-destructive shadow-md">
      {text}
    </div>
  );
}
