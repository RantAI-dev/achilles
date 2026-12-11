import React, { useEffect, useRef, useState } from 'react';
import { CalendarClock, Check } from 'lucide-react';
import { cn } from '../../lib/cn';

/** How far the row must travel before letting go acts; short of it the row springs back. */
export const SWIPE_COMMIT_PX = 88;
/** Movement before the gesture picks a direction, so a vertical scroll never moves the row. */
const LOCK_PX = 8;

export interface PhoneSwipeRowProps {
  /** Swipe right. */
  onComplete: () => void;
  /** Swipe left. Without it the row does not move that way. */
  onSnooze?: () => void;
  completeLabel: string;
  snoozeLabel: string;
  children: React.ReactNode;
  className?: string;
}

/**
 * A list row that follows the finger sideways: right completes, left moves the task to tomorrow.
 * The colour behind stays faint until the row passes the commit point, so a short drag shows
 * what would happen without doing it. Taps, pinches and vertical scrolls pass through untouched.
 */
export const PhoneSwipeRow: React.FC<PhoneSwipeRowProps> = ({ onComplete, onSnooze, completeLabel, snoozeLabel, children, className }) => {
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const lock = useRef<'x' | 'y' | null>(null);
  const moved = useRef(false);
  const travel = useRef(0);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [leaving, setLeaving] = useState<'left' | 'right' | null>(null);

  const move = (next: number) => {
    travel.current = next;
    setDx(next);
  };

  // A second finger anywhere means a pinch or a stray touch, not this swipe. Listens only during one.
  const stopWatching = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWatching.current?.(), []);

  const end = () => {
    start.current = null;
    stopWatching.current?.();
    stopWatching.current = null;
    setDragging(false);
    // The click of a mouse drag follows at once; any later one is a real tap, or a key on the circle.
    window.setTimeout(() => (moved.current = false), 50);
  };
  const cancel = () => {
    if (!start.current) return;
    end();
    move(0);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!e.isPrimary || leaving || (e.pointerType === 'mouse' && e.button !== 0)) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
    lock.current = null;
    moved.current = false;
    const onOther = (other: PointerEvent) => {
      if (other.pointerId !== start.current?.id) cancel();
    };
    stopWatching.current?.();
    window.addEventListener('pointerdown', onOther, true);
    stopWatching.current = () => window.removeEventListener('pointerdown', onOther, true);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const s = start.current;
    if (!s || s.id !== e.pointerId) return;
    const mx = e.clientX - s.x;
    const my = e.clientY - s.y;
    if (lock.current === null && (Math.abs(mx) > LOCK_PX || Math.abs(my) > LOCK_PX)) {
      lock.current = Math.abs(mx) > Math.abs(my) ? 'x' : 'y';
      if (lock.current === 'x') {
        e.currentTarget.setPointerCapture?.(e.pointerId);
        setDragging(true);
      }
    }
    if (lock.current !== 'x') return;
    moved.current = true;
    move(onSnooze ? mx : Math.max(0, mx));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (start.current?.id !== e.pointerId) return;
    end();
    const side = travel.current > SWIPE_COMMIT_PX ? 'right' : travel.current < -SWIPE_COMMIT_PX ? 'left' : null;
    if (!side) return move(0);
    setLeaving(side);
    window.setTimeout(() => {
      if (side === 'right') onComplete();
      else onSnooze?.();
      // The task usually leaves the list here. When it stays, its row comes back.
      setLeaving(null);
      move(0);
    }, 200);
  };

  const far = Math.abs(dx) > SWIPE_COMMIT_PX;
  const offset = leaving === 'right' ? '100%' : leaving === 'left' ? '-100%' : `${dx}px`;

  return (
    <div className={cn('relative overflow-hidden', className)}>
      <div
        aria-hidden="true"
        className={cn(
          // A dark shade of the tone itself: white on these bars is too faint to read.
          'absolute inset-0 flex items-center gap-1.5 bg-(--ce-bar) px-5 text-[13px] font-semibold text-[color-mix(in_oklab,var(--ce-bar)_30%,black)] transition-[filter] duration-150',
          dx > 0 ? 'justify-start cal-tone-green' : 'justify-end cal-tone-orange',
          dx === 0 && 'invisible',
          !far && !leaving && 'saturate-[.45]'
        )}
      >
        {dx > 0 ? (
          <>
            <Check className="h-4 w-4" strokeWidth={2.6} />
            {completeLabel}
          </>
        ) : (
          <>
            {snoozeLabel}
            <CalendarClock className="h-4 w-4" />
          </>
        )}
      </div>
      <div
        // Both swipes belong to the row, so a right swipe here does not also open the side drawer.
        data-no-swipe
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={cancel}
        // A drag that moved the row must not also count as a tap that opens the task.
        onClickCapture={(e) => {
          if (moved.current) {
            e.stopPropagation();
            e.preventDefault();
            moved.current = false;
          }
        }}
        style={{ transform: `translateX(${offset})` }}
        className={cn(
          'relative bg-background [touch-action:pan-y_pinch-zoom]',
          !dragging && 'transition-transform duration-[250ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none'
        )}
      >
        {children}
      </div>
    </div>
  );
};
