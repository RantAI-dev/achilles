import { afterEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TimeZoneField } from '../TimeZoneField';

function Harness({ initial, onSpy }: { initial: string | null; onSpy: (next: string | null) => void }) {
  const [value, setValue] = useState<string | null>(initial);
  return (
    <TimeZoneField
      value={value}
      onChange={(next) => {
        onSpy(next);
        setValue(next);
      }}
    />
  );
}

async function openPicker() {
  const trigger = document.querySelector('button[id$="-trigger"]') as HTMLElement;
  await userEvent.click(trigger);
}

afterEach(cleanup);

describe('TimeZoneField', () => {
  it('filters the list by city, abbreviation and offset', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    const search = screen.getByRole('combobox', { name: 'Time zones' });

    await userEvent.type(search, 'jakarta');
    expect(screen.getByText('(UTC+07:00) Jakarta', { exact: false })).toBeTruthy();

    await userEvent.clear(search);
    await userEvent.type(search, 'WIB');
    expect(screen.getByText('(UTC+07:00) Jakarta', { exact: false })).toBeTruthy();

    await userEvent.clear(search);
    await userEvent.type(search, 'zzz-no-match');
    expect(screen.getByText('No time zone matches.')).toBeTruthy();
  });

  it('selects with the keyboard and reports the IANA id', async () => {
    const seen: Array<string | null> = [];
    render(<Harness initial={null} onSpy={(next) => seen.push(next)} />);
    await openPicker();
    await userEvent.type(screen.getByRole('combobox', { name: 'Time zones' }), 'jakarta');
    // cmdk highlights the first match as the search changes, so Enter picks it.
    await userEvent.keyboard('{Enter}');
    expect(seen).toEqual(['Asia/Jakarta']);
  });

  it('clears to No time zone from the list', async () => {
    const seen: Array<string | null> = [];
    render(<Harness initial="Asia/Jakarta" onSpy={(next) => seen.push(next)} />);
    await openPicker();
    const list = await screen.findByRole('listbox');
    await userEvent.click(within(list).getByRole('option', { name: /No time zone/ }));
    expect(seen).toEqual([null]);
    expect(screen.getByText('No time zone', { selector: 'span' })).toBeTruthy();
  });

  it('marks the selected zone with a check', async () => {
    render(<Harness initial="Asia/Jakarta" onSpy={() => {}} />);
    await openPicker();
    const option = await screen.findByRole('option', { name: /Jakarta/ });
    expect(option.querySelector('svg')).not.toBeNull();
  });
});
