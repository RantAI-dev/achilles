import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import type { WorkingHours } from '../../../lib/workingHours';
import { ProfileHoursStrip } from '../ProfileHoursStrip';

const HOURS: WorkingHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

describe('ProfileHoursStrip label', () => {
  it('says the local time is inside working hours when the state is working', () => {
    render(<ProfileHoursStrip hours={HOURS} local={{ time: '12:00', weekday: 3, minutes: 720 }} state="working" />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Local time 12:00, inside working hours');
  });

  it('says the local time is outside working hours when the band is drawn but the marker is past it', () => {
    render(<ProfileHoursStrip hours={HOURS} local={{ time: '20:30', weekday: 3, minutes: 1230 }} state="off_hours" />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Local time 20:30, outside working hours');
  });

  it('says it is a day off, with no band, on a day off', () => {
    render(<ProfileHoursStrip hours={HOURS} local={{ time: '12:00', weekday: 6, minutes: 720 }} state="day_off" />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Local time 12:00, day off');
  });
});
