import React from 'react';
import { Check } from 'lucide-react';

interface ReadIndicatorProps {
  readers: number;
  total: number;
}

/** "Sent" until somebody reads it, then "Read" in a direct chat or "Read by 4" in a group. */
export const ReadIndicator: React.FC<ReadIndicatorProps> = ({ readers, total }) => {
  if (total <= 0) return null;

  const read = Math.max(0, Math.min(readers, total));
  const label = `Read by ${read} of ${total}`;

  return (
    <span role="img" aria-label={label} title={label} className="inline-flex items-center gap-1">
      {read > 0 && <Check className="h-3.5 w-3.5" />}
      {read === 0 ? 'Sent' : total === 1 ? 'Read' : `Read by ${read}`}
    </span>
  );
};
