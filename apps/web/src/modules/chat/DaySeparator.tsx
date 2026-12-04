import React from 'react';
import { formatDaySeparatorLabel } from './chatHelpers';

interface DaySeparatorProps {
  dayKey: string;
  timeZone: string;
}

export const DaySeparator: React.FC<DaySeparatorProps> = ({ dayKey, timeZone }) => {
  const label = formatDaySeparatorLabel(dayKey, timeZone);

  return (
    <div className="my-4 flex items-center justify-center" role="separator" aria-label={label}>
      <span className="rounded-full border border-border/60 bg-muted/75 px-3 py-0.5 text-[11px] font-medium text-muted-foreground select-none">
        {label}
      </span>
    </div>
  );
};
