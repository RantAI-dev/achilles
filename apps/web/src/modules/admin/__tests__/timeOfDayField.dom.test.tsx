import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TimeOfDayField } from '../TimeOfDayField';

describe('TimeOfDayField', () => {
  it('commits a typed 12-hour time as 24-hour HH:MM when the field loses focus', async () => {
    const seen: string[] = [];
    render(
      <>
        <TimeOfDayField id="start" value="09:00" onChange={(next) => seen.push(next)} />
        <button type="button">elsewhere</button>
      </>,
    );
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, '9.30 pm');
    await userEvent.click(screen.getByText('elsewhere'));
    expect(seen).toEqual(['21:30']);
  });

  it('passes text that is not a time through, so the form error shows instead of a silent change', async () => {
    const seen: string[] = [];
    render(
      <>
        <TimeOfDayField id="end" value="18:00" onChange={(next) => seen.push(next)} allowMidnight />
        <button type="button">elsewhere</button>
      </>,
    );
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, 'soon');
    await userEvent.click(screen.getByText('elsewhere'));
    expect(seen).toEqual(['soon']);
  });
});
