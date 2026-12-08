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
  it('shows the full long name with the Clear button, and the chip keeps its own width', async () => {
    const cleared = { count: 0 };
    renderHeader(cleared);

    const chipText = await screen.findByText(`Showing ${LONG_NAME}'s calendar`);
    expect(chipText).toBeTruthy();
    const clear = screen.getByRole('button', { name: 'Clear' });
    expect(clear).toBeTruthy();

    // The chip must not shrink to a sliver: it keeps its width and only the name may
    // truncate, within a cap wide enough for a ~30 character name.
    const chip = chipText.closest('div');
    expect(chip).not.toBeNull();
    expect(chip!.className).toContain('shrink-0');
    expect(chipText.className).toContain('truncate');
    expect(chipText.className).toContain('max-w-');

    const user = userEvent.setup();
    await user.click(clear);
    expect(cleared.count).toBe(1);
  });
});
