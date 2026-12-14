import React from 'react';
import { formatDaySeparatorLabel } from './chatHelpers';

interface DaySeparatorProps {
  dayKey: string;
  timeZone: string;
}

export const DaySeparator: React.FC<DaySeparatorProps> = ({ dayKey, timeZone }) => {
  const label = formatDaySeparatorLabel(dayKey, timeZone);

  return (
    <div className="mt-5 mb-3 flex items-center justify-center" role="separator" aria-label={label}>
      <span className="text-xs font-medium text-muted-foreground select-none">
        {label}
      </span>
    </div>
  );
};

/** Marks where the messages that arrived since the last visit start. */
export const UnreadSeparator: React.FC = () => (
  <div
    role="separator"
    aria-label="New messages"
    className="cal-tone-red flex items-center gap-2.5 text-xs font-medium text-[var(--ce-text)] before:h-px before:flex-1 before:bg-[var(--ce-bar)] before:opacity-30 after:h-px after:flex-1 after:bg-[var(--ce-bar)] after:opacity-30"
  >
    New
  </div>
);
