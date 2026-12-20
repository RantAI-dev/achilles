import { describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DatePicker } from '../date-picker';

describe('DatePicker', () => {
  it('opens on the selected date month and moves when the value prop changes', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <DatePicker
        value="2026-03-15"
        onValueChange={() => {}}
        aria-label="Due date"
      />
    );

    const trigger = screen.getByRole('button', { name: 'Due date' });
    await user.click(trigger);

    expect(screen.getByRole('grid', { name: 'March 2026' })).toBeTruthy();

    rerender(
      <DatePicker
        value="2026-08-20"
        onValueChange={() => {}}
        aria-label="Due date"
      />
    );

    expect(screen.getByRole('grid', { name: 'August 2026' })).toBeTruthy();
    expectAbsent(screen.queryByRole('grid', { name: 'March 2026' }));
  });

  it('does not leak rendered DOM or open popovers between tests', () => {
    expectAbsent(screen.queryByRole('button', { name: 'Due date' }));
    expectAbsent(screen.queryByRole('grid'));

    render(
      <DatePicker
        value="2026-11-04"
        onValueChange={() => {}}
        aria-label="Follow-up date"
      />
    );

    expect(screen.getByRole('button', { name: 'Follow-up date' })).toBeTruthy();
  });

  it('marks the given day as today instead of the browser day', async () => {
    const user = userEvent.setup();
    render(<DatePicker value="2031-03-15" todayIso="2031-03-20" onValueChange={() => {}} aria-label="Due date" />);
    await user.click(screen.getByRole('button', { name: 'Due date' }));
    const cell = [...screen.getByRole('grid', { name: 'March 2031' }).querySelectorAll('button')].find((b) => b.textContent === '20');
    expect(cell?.className).toContain('var(--cal-today)');
  });
});
