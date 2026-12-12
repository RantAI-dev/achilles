// The repeat form judges "changed" against the initial applied at this opening. After midnight the
// default start of a new event rolls over, and an untouched rule must still read as unchanged — or
// the scope dialog refuses "This event". A rule the user typed also survives a later change of
// `initial` (a refetch, or the series master arriving).
import { describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { SeriesStart } from '../../../lib/rrule';
import { defaultRepeatState, type RepeatState } from '../recurrenceRule';
import { useRecurrenceForm } from '../useRecurrenceForm';

const start: SeriesStart = { kind: 'timed', startLocal: '2026-12-11T10:00:00', timeZone: 'UTC', durationMinutes: 60 };

function renderRepeat(initial: RepeatState, openingKey: string) {
  return renderHook(
    ({ initial }: { initial: RepeatState }) =>
      useRecurrenceForm({ open: true, openingKey, initial, start, previewStart: null, hasRoom: false }),
    { initialProps: { initial } }
  );
}

describe('useRecurrenceForm across a midnight roll of the default start', () => {
  it('an untouched repeat reads as unchanged when the default start rolls over', () => {
    const { result, rerender } = renderRepeat(defaultRepeatState('2026-12-11'), 'new:null');
    expect(result.current.changed).toBe(false);

    rerender({ initial: defaultRepeatState('2026-12-12') });
    expect(result.current.changed).toBe(false);
  });

  it('a rule the user typed survives a later change of the initial', () => {
    const { result, rerender } = renderRepeat(defaultRepeatState('2026-12-11'), 'edit:ev-1');
    act(() =>
      result.current.setState({ ...result.current.state, freq: 'weekly', weekdays: [3] })
    );
    expect(result.current.changed).toBe(true);

    rerender({ initial: defaultRepeatState('2026-12-12') });
    expect(result.current.state.freq).toBe('weekly');
    expect(result.current.state.weekdays).toEqual([3]);
  });
});
