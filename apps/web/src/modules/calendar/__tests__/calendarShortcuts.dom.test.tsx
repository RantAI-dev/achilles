// D, W, M, R and T on the Calendar page: each key does its one thing, and none of them fires
// while typing, with a modifier, or while a dialog, popover, menu or list box is open.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { SegmentedControlOption } from '../../../components/ui/SegmentedControl';
import type { CalendarViewMode } from '../../../types/achilles';
import { useViewShortcuts } from '../CalendarHeader';

const OPTIONS: SegmentedControlOption<CalendarViewMode>[] = [
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'rooms', label: 'Rooms' },
];

function Harness({ layer }: { layer?: string }) {
  const [view, setView] = useState<CalendarViewMode>('week');
  const [today, setToday] = useState(0);
  useViewShortcuts(OPTIONS, setView, () => setToday((n) => n + 1));
  return (
    <div>
      <output aria-label="view">{view}</output>
      <output aria-label="today">{today}</output>
      <input aria-label="Title" />
      <button type="button">Plain</button>
      {layer && (
        <div role={layer}>
          <button type="button">Inside</button>
        </div>
      )}
    </div>
  );
}

const view = () => screen.getByLabelText('view').textContent;
const today = () => screen.getByLabelText('today').textContent;
const press = (key: string, init: KeyboardEventInit = {}, target: Element = screen.getByText('Plain')) =>
  fireEvent.keyDown(target, { key, ...init });

afterEach(cleanup);

describe('calendar view shortcuts', () => {
  it('D, W, M and R switch the view and T jumps to today', () => {
    render(<Harness />);
    press('d');
    expect(view()).toBe('day');
    press('m');
    expect(view()).toBe('month');
    press('R');
    expect(view()).toBe('rooms');
    press('w');
    expect(view()).toBe('week');
    press('t');
    expect(today()).toBe('1');
  });

  it('ignores keys typed into a field', () => {
    render(<Harness />);
    press('d', {}, screen.getByLabelText('Title'));
    expect(view()).toBe('week');
  });

  it('ignores keys with a modifier held', () => {
    render(<Harness />);
    for (const mod of ['metaKey', 'ctrlKey', 'altKey'] as const) press('d', { [mod]: true });
    expect(view()).toBe('week');
  });

  for (const layer of ['dialog', 'menu', 'listbox']) {
    it(`ignores keys while a ${layer} is open, from inside it or from the page`, () => {
      render(<Harness layer={layer} />);
      press('m', {}, screen.getByText('Inside'));
      press('d');
      press('t');
      expect(view()).toBe('week');
      expect(today()).toBe('0');
    });
  }
});
