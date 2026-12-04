import React from 'react';
import type { LocalTime, WorkingHours } from '../../lib/workingHours';
import { hoursStripGeometry } from './hoursStrip';

interface ProfileHoursStripProps {
  hours: WorkingHours | null | undefined;
  local: LocalTime;
}

/** A thin 24-hour strip: the working band on a working day, and a marker at the current local time. */
export const ProfileHoursStrip: React.FC<ProfileHoursStripProps> = ({ hours, local }) => {
  const geometry = hoursStripGeometry(hours, local);
  if (!geometry) return null;
  return (
    <div
      className="relative h-2 rounded-full bg-muted"
      role="img"
      aria-label={`Local time ${local.time}${geometry.band ? ', inside working hours band' : ''}`}
    >
      {geometry.band && (
        <div
          className="absolute top-0 h-full rounded-full bg-primary/35"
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
