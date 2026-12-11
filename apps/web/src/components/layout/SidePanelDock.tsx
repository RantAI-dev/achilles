import React, { useEffect, useRef, useState } from 'react';
import { useIsPhone } from '../../lib/phone';
import { Tooltip } from '../ui/tooltip';

const MIN_WIDTH = 320;
const MAX_WIDTH = 520;
const DEFAULT_WIDTH = 380;
// Drag distance before a press on the divider counts as a resize instead of a click (which closes).
const DRAG_THRESHOLD = 3;
const SLIDE_MS = 240;
const GAP = 8;

const clamp = (w: number) => Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, w)));

function readStoredWidth(key: string): number {
  try {
    const raw = window.localStorage.getItem(key);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? clamp(n) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function storeWidth(key: string, width: number) {
  try {
    window.localStorage.setItem(key, String(width));
  } catch {
    // Private windows can refuse storage; the width then lasts for this session only.
  }
}

interface SidePanelDockProps {
  open: boolean;
  onClose: () => void;
  /** Names the divider for screen readers, e.g. "Copilot". */
  label: string;
  storageKey: string;
  children: React.ReactNode;
}

/**
 * The right inset panel. It pushes the work panel instead of covering it. Its left edge is the
 * divider: a click closes the panel, a drag resizes it, and the arrow keys resize it from the keyboard.
 * Below 768px there is no room to push the page, so the panel becomes a sheet from the bottom over
 * everything but the status bar; its own close button and Esc close it.
 */
export const SidePanelDock: React.FC<SidePanelDockProps> = ({ open, onClose, label, storageKey, children }) => {
  const [width, setWidth] = useState(() => readStoredWidth(storageKey));
  const [resizing, setResizing] = useState(false);
  // Keeps the content mounted while the panel slides shut, then drops it.
  const [present, setPresent] = useState(open);
  const drag = useRef<{ x0: number; w0: number; moved: boolean } | null>(null);
  const sheet = useIsPhone();
  const sheetRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const t = window.setTimeout(() => setPresent(false), SLIDE_MS);
    return () => window.clearTimeout(t);
  }, [open]);

  // A sheet covers the page and whatever opened it, so focus moves into it (its first field, or the
  // sheet itself) and goes back to the opener when it closes, for Esc and screen readers.
  // Waits for `present`: the content mounts a render after `open`.
  useEffect(() => {
    if (!sheet || !open || !present) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => {
      const el = sheetRef.current;
      if (!el || el.contains(document.activeElement)) return;
      const field = el.querySelector<HTMLElement>('textarea:not([disabled]), input:not([type="hidden"]):not([disabled])');
      (field ?? el).focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      if (opener?.isConnected && sheetRef.current?.contains(document.activeElement)) opener.focus({ preventScroll: true });
    };
  }, [sheet, open, present]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x0: e.clientX, w0: width, moved: false };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = d.x0 - e.clientX;
    if (!d.moved && Math.abs(dx) <= DRAG_THRESHOLD) return;
    if (!d.moved) {
      d.moved = true;
      setResizing(true);
    }
    setWidth(clamp(d.w0 + dx));
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (d.moved) {
      setResizing(false);
      storeWidth(storageKey, width);
    } else {
      onClose();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const next = clamp(width + (e.key === 'ArrowLeft' ? 16 : -16));
      setWidth(next);
      storeWidth(storageKey, next);
    }
  };

  if (sheet) {
    return (
      <div
        className={`fixed inset-x-0 bottom-0 top-[calc(env(safe-area-inset-top)+12px)] z-50 transition-[opacity,transform] duration-[320ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
          open ? 'opacity-100 translate-y-0' : 'pointer-events-none opacity-0 translate-y-full'
        }`}
        inert={!open}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        {present && (
          <section
            ref={sheetRef}
            tabIndex={-1}
            aria-label={label}
            className="h-full flex flex-col overflow-hidden rounded-t-[22px] outline-none bg-background pb-[env(safe-area-inset-bottom)] shadow-(--sheet-shadow)"
          >
            {children}
          </section>
        )}
      </div>
    );
  }

  return (
    <div
      className={`relative h-full shrink-0 overflow-hidden ${
        resizing ? 'select-none cursor-col-resize' : 'transition-[width] duration-[240ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none'
      }`}
      style={{ width: open ? width + GAP : 0 }}
      inert={!open}
    >
      {present && (
        <div className="absolute inset-y-0 right-0 flex" style={{ width: width + GAP }}>
          <Tooltip content="Click to close · drag to resize" side="left" disabled={resizing}>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={`Resize ${label}`}
              aria-valuemin={MIN_WIDTH}
              aria-valuemax={MAX_WIDTH}
              aria-valuenow={width}
              tabIndex={0}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onKeyDown={onKeyDown}
              className="group relative w-2 shrink-0 cursor-col-resize touch-none outline-none"
            >
              <span
                className={`absolute left-[2px] top-4 bottom-4 w-[3px] rounded-full transition-colors duration-150 group-hover:bg-brand group-focus-visible:bg-brand ${
                  resizing ? 'bg-brand' : 'bg-transparent'
                }`}
              />
            </div>
          </Tooltip>
          <section
            aria-label={label}
            className={`flex-1 min-w-0 h-full flex flex-col overflow-hidden rounded-2xl bg-background shadow-[0_0_0_1px_var(--panel-ring),0_1px_2px_rgb(16_24_40/0.04)] transition-opacity duration-200 ease-out motion-reduce:transition-none ${open ? 'opacity-100' : 'opacity-0'}`}
          >
            {children}
          </section>
        </div>
      )}
    </div>
  );
};
