// The "Showing <name>'s calendar" chip at a long name: full text at desktop width, Clear visible.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CalendarHeader } from '../CalendarHeader';
import type { CalendarViewMode } from '../../../types/achilles';
import type { SegmentedControlOption } from '../../../components/ui/SegmentedControl';

const LONG_NAME = 'Alexandra Montgomery';

function renderHeader(cleared: { count: number }) {
  const modes: SegmentedControlOption<CalendarViewMode>[] = [
    { value: 'day', label: 'Day' },
    { value: 'week', label: 'Week' },
    { value: 'month', label: 'Month' },
    { value: 'rooms', label: 'Rooms' },
  ];
  render(
    <CalendarHeader
      headerTitle="December 2026"
      todayIso="2026-12-07"
      effectiveViewMode="week"
      viewModeOptions={modes}
      onPrev={() => {}}
      onToday={() => {}}
      onNext={() => {}}
      onViewModeChange={() => {}}
      onSmartSchedule={() => {}}
      onNewEvent={() => {}}
      viewedUser={{ name: LONG_NAME }}
      onClearViewedUser={() => {
        cleared.count += 1;
      }}
      focusUnavailable={false}
      onDismissFocusUnavailable={() => {}}
    />
  );
}

afterEach(() => cleanup());

describe('viewed user chip', () => {
  it('shows the full long name with the Clear button, and the chip has its own row under the header', async () => {
    const cleared = { count: 0 };
    renderHeader(cleared);

    const chipText = await screen.findByText(`Showing ${LONG_NAME}'s calendar`);
    expect(chipText).toBeTruthy();
    const clear = screen.getByRole('button', { name: 'Clear' });
    expect(clear).toBeTruthy();

    // The chip sits on its own row under the header, so the header's toolbar never covers it
    // (at 1440 px it ran under Day/Week/Month when it shared the header row).
    expect(chipText.closest('header')).toBeNull();
    expect(clear.closest('header')).toBeNull();

    const user = userEvent.setup();
    await user.click(clear);
    expect(cleared.count).toBe(1);
  });
});
