import React, { useRef, useState } from 'react';
import { Tooltip } from '../ui/tooltip';
import {
  SIDEBAR_COLLAPSE_AT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  isSidebarSnapPoint,
  setSidebarDrag,
  setSidebarWidth,
  snapSidebarWidth,
  useSidebarWidth,
} from './sidebarWidth';
import { useModuleMenu } from './useModuleMenu';

// Drag distance before a press on the edge counts as a resize instead of a click (which toggles).
const DRAG_THRESHOLD = 3;
const KEY_STEP = 16;

/**
 * The module menu's right edge. A click hides or shows the menu, like the rail mark; a drag resizes
 * it, pulling onto a few snap widths, and dragging far past the minimum folds it away. While the menu
 * is hidden the edge stays at the panel's left side as a click target to bring it back (keyboard
 * users have the rail mark for that, so the hidden-state copy is kept from them).
 */
export const SidebarEdgeToggle: React.FC = () => {
  const menu = useModuleMenu();
  const { width, resizing, collapsing } = useSidebarWidth();
  const drag = useRef<{ x0: number; w0: number; moved: boolean; fold: boolean } | null>(null);
  const [snapped, setSnapped] = useState(false);
  // A drag also ends in a click event; this swallows that one click so a resize never toggles.
  const swallowClick = useRef(false);
  if (!menu.hasMenu) return null;

  const endDrag = () => {
    document.documentElement.style.removeProperty('cursor');
    document.documentElement.style.removeProperty('user-select');
    setSidebarDrag(false, false);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !menu.open) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x0: e.clientX, w0: width, moved: false, fold: false };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d) return;
    const raw = d.w0 + e.clientX - d.x0;
    if (!d.moved && Math.abs(e.clientX - d.x0) <= DRAG_THRESHOLD) return;
    if (!d.moved) {
      d.moved = true;
      document.documentElement.style.cursor = 'col-resize';
      document.documentElement.style.userSelect = 'none';
    }
    const fold = raw < SIDEBAR_COLLAPSE_AT;
    d.fold = fold;
    setSidebarDrag(true, fold);
    const next = snapSidebarWidth(raw);
    setSnapped(!fold && isSidebarSnapPoint(next));
    setSidebarWidth(fold ? d.w0 : next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (!d.moved) return;
    swallowClick.current = true;
    const folded = d.fold;
    endDrag();
    setSnapped(false);
    // The width kept for next time is the one before the fold, so reopening restores it.
    setSidebarWidth(folded ? d.w0 : width, true);
    if (folded) menu.toggle();
  };

  const onClick = () => {
    if (swallowClick.current) {
      swallowClick.current = false;
      return;
    }
    menu.toggle();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next = snapSidebarWidth(width + (e.key === 'ArrowRight' ? KEY_STEP : -KEY_STEP));
    // Keys step past a snap point instead of sticking to it.
    setSidebarWidth(next === width ? width + (e.key === 'ArrowRight' ? KEY_STEP : -KEY_STEP) : next, true);
  };

  const lineTone = collapsing ? 'bg-brand/30' : resizing ? (snapped ? 'bg-brand' : 'bg-brand/50') : 'bg-transparent';

  return (
    <div className="relative w-0 shrink-0 max-md:hidden">
      <Tooltip content={menu.open ? 'Click to close · drag to resize' : menu.label} side="right" sideOffset={6} disabled={resizing}>
        <button
          type="button"
          onClick={onClick}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDown={onKeyDown}
          {...(menu.open
            ? {
                role: 'separator',
                'aria-orientation': 'vertical' as const,
                'aria-label': 'Resize module menu',
                'aria-valuemin': SIDEBAR_MIN,
                'aria-valuemax': SIDEBAR_MAX,
                'aria-valuenow': width,
              }
            : { tabIndex: -1, 'aria-hidden': true })}
          className={`group absolute inset-y-0 z-10 w-2 outline-none touch-none ${
            menu.open ? '-left-1 cursor-col-resize' : 'left-0 cursor-pointer'
          }`}
        >
          <span
            aria-hidden="true"
            className={`absolute top-4 bottom-4 w-[3px] rounded-full transition-colors duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-hover:bg-brand group-focus-visible:bg-brand motion-reduce:transition-none ${lineTone} ${
              menu.open ? 'left-[2.5px]' : 'left-0.5'
            }`}
          />
        </button>
      </Tooltip>
    </div>
  );
};
