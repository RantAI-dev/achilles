import { describe, expect, it } from 'bun:test';
import { useState } from 'react';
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

  it('shows all the 15-minute steps when the list opens', async () => {
    render(<TimeOfDayField id="start" value="09:00" onChange={() => {}} />);
    await userEvent.click(screen.getByRole('combobox'));
    const options = await screen.findAllByRole('option');
    expect(options.length).toBe(96);
    expect(options[0].textContent).toBe('00:00');
  });

  it('narrows to the typed time', async () => {
    render(<TimeOfDayField id="start" value="" onChange={() => {}} />);
    const input = screen.getByRole('combobox');
    await userEvent.type(input, '9:30');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['09:30']);
  });

  it('narrows to 09:30 for the digits 930', async () => {
    render(<TimeOfDayField id="start" value="" onChange={() => {}} />);
    await userEvent.type(screen.getByRole('combobox'), '930');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['09:30']);
  });

  it('submits the typed time when Enter is pressed in a form', async () => {
    const submitted: string[] = [];
    function Form() {
      const [value, setValue] = useState('09:00');
      return (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitted.push(value);
          }}
        >
          <TimeOfDayField id="start" value={value} onChange={setValue} />
          <button type="submit">Save</button>
        </form>
      );
    }
    render(<Form />);
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, '9.30 pm');
    await userEvent.keyboard('{Enter}');
    expect(submitted).toEqual(['21:30']);
  });

  it('commits invalid text on the first Enter', async () => {
    const seen: string[] = [];
    render(<TimeOfDayField id="end" value="18:00" onChange={(next) => seen.push(next)} allowMidnight />);
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, 'soon');
    await userEvent.keyboard('{Enter}');
    expect(seen).toEqual(['soon']);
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

  it('commits once for an Enter that selects the highlighted step, even after a tick, and a later pick still commits (W2-15)', async () => {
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
    await userEvent.keyboard('{Enter}');
    // Base UI's selection for that Enter has no timer to wait for; after a tick it must still not commit again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual(['21:30']);

    await userEvent.clear(input);
    await userEvent.type(input, '10:00');
    await userEvent.click(await screen.findByRole('option', { name: '10:00' }));
    expect(seen).toEqual(['21:30', '10:00']);
  });
});
