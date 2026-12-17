import React from 'react';
import type { LocalTime, WorkingHours, WorkingState } from '../../lib/workingHours';
import { hoursStripGeometry } from './hoursStrip';

interface ProfileHoursStripProps {
  hours: WorkingHours | null | undefined;
  local: LocalTime;
  /** The same state the card's text shows, so the label and the visible words never disagree. */
  state: WorkingState;
  /** The working band's fill; the profile card keeps the default. */
  bandClass?: string;
}

// The band is drawn on a working day; the label says whether the marker is inside it.
const STATE_NOTE: Record<WorkingState, string> = {
  working: ', inside working hours',
  off_hours: ', outside working hours',
  day_off: ', day off',
  unknown: '',
};

/** A thin 24-hour strip: the working band on a working day, and a marker at the current local time. */
export const ProfileHoursStrip: React.FC<ProfileHoursStripProps> = ({ hours, local, state, bandClass = 'bg-primary/35' }) => {
  const geometry = hoursStripGeometry(hours, local);
  if (!geometry) return null;
  return (
    <div
      className="relative h-2 rounded-full bg-muted"
      role="img"
      aria-label={`Local time ${local.time}${STATE_NOTE[state]}`}
    >
      {geometry.band && (
        <div
          className={`absolute top-0 h-full rounded-full ${bandClass}`}
          style={{ left: `${geometry.band.left}%`, width: `${geometry.band.width}%` }}
        />
      )}
      <div
        className="absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground"
        style={{ left: `${geometry.markerLeft}%` }}
      />
    </div>
  );
};
