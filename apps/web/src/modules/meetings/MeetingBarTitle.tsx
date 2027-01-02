import React, { useEffect, useState } from 'react';

function formatClock(now: Date): string {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export const peopleLabel = (count: number) => (count === 1 ? '1 person' : `${count} people`);

/** Local time as HH:mm, refreshed every 15 seconds, so the minute is never more than 15 s late. */
export function useClock(): string {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);
  return formatClock(now);
}

/**
 * The left zone of the control bar, as in Google Meet: the clock and how many are here. The title
 * is in the page header already. The bar hides this zone only when its row wraps.
 */
export const MeetingBarTitle: React.FC<{ count: number; titleRef?: React.Ref<HTMLDivElement> }> = ({ count, titleRef }) => {
  const clock = useClock();
  return (
    <div ref={titleRef} className="flex min-w-0 items-center gap-3 text-sm text-zinc-300">
      <span className="shrink-0 font-medium tabular-nums text-zinc-100">{clock}</span>
      <span aria-hidden className="h-4 w-px bg-white/15" />
      <span className="truncate">{peopleLabel(count)}</span>
    </div>
  );
};
