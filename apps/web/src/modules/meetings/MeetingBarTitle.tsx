import React, { useEffect, useState } from 'react';

function formatClock(now: Date): string {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

/** Local time as HH:mm, refreshed every 15 seconds, so the minute is never more than 15 s late. */
function useClock(): string {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);
  return formatClock(now);
}

/** The left zone of the control bar: the meeting title and the clock. Hidden when the bar is narrower than 1280 px. */
export const MeetingBarTitle: React.FC<{ title: string }> = ({ title }) => {
  const clock = useClock();
  return (
    <div className="hidden min-w-0 items-center gap-3 @7xl:flex">
      <span className="truncate text-sm text-zinc-300">{title}</span>
      <span className="shrink-0 text-sm tabular-nums text-zinc-300">{clock}</span>
    </div>
  );
};
