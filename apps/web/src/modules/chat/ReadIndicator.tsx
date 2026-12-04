import React from 'react';
import { Tooltip } from '../../components/ui/tooltip';

interface ReadIndicatorProps {
  readers: number;
  total: number;
}

const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const ReadIndicator: React.FC<ReadIndicatorProps> = ({ readers, total }) => {
  if (total <= 0) return null;

  const clampedReaders = Math.max(0, Math.min(readers, total));
  const label = `Read by ${clampedReaders} of ${total}`;
  const allRead = clampedReaders >= total;
  const unread = clampedReaders === 0;
  const fraction = clampedReaders / total;

  return (
    <Tooltip content={label} side="left">
      <span
        aria-label={label}
        className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center select-none"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          className="h-3.5 w-3.5"
          aria-hidden="true"
        >
          {allRead ? (
            <>
              <circle cx="7" cy="7" r="6.25" className="fill-primary" />
              <path
                d="M4.2 7.15L6.05 9L9.8 5.25"
                fill="none"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="stroke-primary-foreground"
              />
            </>
          ) : unread ? (
            <circle
              cx="7"
              cy="7"
              r={RADIUS}
              fill="none"
              strokeWidth="1.5"
              className="stroke-muted-foreground/55"
            />
          ) : (
            <>
              <circle
                cx="7"
                cy="7"
                r={RADIUS}
                fill="none"
                strokeWidth="1.5"
                className="stroke-primary/25"
              />
              <circle
                cx="7"
                cy="7"
                r={RADIUS}
                fill="none"
                strokeWidth="1.75"
                strokeDasharray={CIRCUMFERENCE}
                strokeDashoffset={CIRCUMFERENCE * (1 - fraction)}
                strokeLinecap="round"
                transform="rotate(-90 7 7)"
                className="stroke-primary"
              />
            </>
          )}
        </svg>
      </span>
    </Tooltip>
  );
};
