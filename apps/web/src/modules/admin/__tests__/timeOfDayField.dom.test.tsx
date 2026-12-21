import { describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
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

  it('first Enter commits 09:30 and does not submit; a second Enter submits 09:30', async () => {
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
    await userEvent.type(input, '9:30');
    await userEvent.keyboard('{Enter}');
    expect(submitted).toEqual([]);
    expect((input as HTMLInputElement).value).toBe('09:30');

    // The list closed on the first Enter and nothing is typed, so this Enter reaches native submission.
    await userEvent.keyboard('{Enter}');
    expect(submitted).toEqual(['09:30']);
  });

  it('Enter with the list open commits the highlighted step without submitting', async () => {
    const seen: string[] = [];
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
          <TimeOfDayField
            id="start"
            value={value}
            onChange={(next) => {
              seen.push(next);
              setValue(next);
            }}
          />
          <button type="submit">Save</button>
        </form>
      );
    }
    render(<Form />);
    const input = screen.getByRole('combobox');
    // Opening the list with no typed text: the arrow keys move the highlight through all 96 steps.
    await userEvent.click(input);
    const options = await screen.findAllByRole('option');
    expect(options.length).toBe(96);
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');
    expect(seen.length).toBe(1);
    expect(options.map((o) => o.textContent)).toContain(seen[0]);
    expect(submitted).toEqual([]);
    expectAbsent(screen.queryByRole('option'));
  });

  it('Enter on an untouched field submits', async () => {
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
    screen.getByRole('combobox').focus();
    await userEvent.keyboard('{Enter}');
    expect(submitted).toEqual(['09:00']);
  });

  it('the Enter that closes the list does not reach a dialog-level key handler', async () => {
    const dialogKeys: string[] = [];
    const submitted: string[] = [];
    render(
      <div onKeyDown={(e) => dialogKeys.push(e.key)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitted.push('submit');
          }}
        >
          <TimeOfDayField id="start" value="09:00" onChange={() => {}} />
          <button type="submit">Save</button>
        </form>
      </div>,
    );
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, '10:30');
    await userEvent.keyboard('{Enter}');
    // Base UI consumes the Enter that closes the open list, so a dialog-level Enter handler never sees it.
    expect(dialogKeys).not.toContain('Enter');
    expect(submitted).toEqual([]);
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

  // A slow render blocks the main thread while React renders, so Base UI's selection and this field's
  // own handlers interleave the way they do under load; the busy wait below is that block.
  function SlowForm({ seen }: { seen: string[] }) {
    const [value, setValue] = useState('09:00');
    const until = Date.now() + 60;
    while (Date.now() < until) {}
    return (
      <>
        <TimeOfDayField
          id="start"
          value={value}
          onChange={(next) => {
            seen.push(next);
            setValue(next);
          }}
        />
        <button type="button">elsewhere</button>
      </>
    );
  }

  it('calls onChange exactly once for one Enter under a slow render (W2-31)', async () => {
    const seen: string[] = [];
    render(<SlowForm seen={seen} />);
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, '9:30');
    await userEvent.keyboard('{Enter}');
    expect(seen).toEqual(['09:30']);
  });

  it('calls onChange exactly once for one blur under a slow render (W2-31)', async () => {
    const seen: string[] = [];
    render(<SlowForm seen={seen} />);
    const input = screen.getByRole('combobox');
    await userEvent.clear(input);
    await userEvent.type(input, '9:30');
    await userEvent.click(screen.getByText('elsewhere'));
    expect(seen).toEqual(['09:30']);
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
