import React, { useRef, useState } from 'react';
import { CalendarClock, Check } from 'lucide-react';
import { cn } from '../../lib/cn';

/** How far the row must travel before letting go acts; short of it the row springs back. */
export const SWIPE_COMMIT_PX = 88;
/** Movement before the gesture picks a direction, so a vertical scroll never moves the row. */
const LOCK_PX = 8;

export interface PhoneSwipeRowProps {
  /** Swipe right. */
  onComplete: () => void;
  /** Swipe left. */
  onSnooze: () => void;
  completeLabel: string;
  snoozeLabel: string;
  children: React.ReactNode;
  className?: string;
}

/**
 * A list row that follows the finger sideways: right completes, left moves the task to tomorrow.
 * The colour behind stays faint until the row passes the commit point, so a short drag shows
 * what would happen without doing it. Taps and vertical scrolls pass through untouched.
 */
export const PhoneSwipeRow: React.FC<PhoneSwipeRowProps> = ({ onComplete, onSnooze, completeLabel, snoozeLabel, children, className }) => {
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const lock = useRef<'x' | 'y' | null>(null);
  const moved = useRef(false);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [leaving, setLeaving] = useState<'left' | 'right' | null>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[role="checkbox"]')) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
    lock.current = null;
    moved.current = false;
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
    setDx(mx);
  };
  const finish = () => {
    if (!start.current) return;
    start.current = null;
    setDragging(false);
    if (dx > SWIPE_COMMIT_PX) {
      setLeaving('right');
      window.setTimeout(onComplete, 200);
    } else if (dx < -SWIPE_COMMIT_PX) {
      setLeaving('left');
      window.setTimeout(() => {
        onSnooze();
        setLeaving(null);
        setDx(0);
      }, 220);
    } else {
      setDx(0);
    }
  };

  const far = Math.abs(dx) > SWIPE_COMMIT_PX;
  const offset = leaving === 'right' ? '100%' : leaving === 'left' ? '-100%' : `${dx}px`;

  return (
    <div className={cn('relative overflow-hidden', className)}>
      <div
        aria-hidden="true"
        className={cn(
          'absolute inset-0 flex items-center gap-1.5 px-5 text-[13px] font-semibold text-white transition-[filter] duration-150',
          dx > 0 ? 'justify-start bg-ok' : 'justify-end cal-tone-orange bg-(--ce-bar)',
          dx === 0 && 'invisible',
          !far && !leaving && 'saturate-[.45] brightness-110'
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
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finish}
        onPointerCancel={finish}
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
          'relative touch-pan-y bg-background',
          !dragging && 'transition-transform duration-[250ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none'
        )}
      >
        {children}
      </div>
    </div>
  );
};
