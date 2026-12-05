import { afterEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TimeZoneField } from '../TimeZoneField';
import { TIME_ZONES } from '../memberProfile';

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

// One input event per query. The list is about 400 rows and re-filters on every change, so typing a
// query key by key renders it once per key; under load that alone can outrun the 5 s test timeout.
async function pasteQuery(input: HTMLElement, query: string) {
  await userEvent.click(input);
  await userEvent.paste(query);
}

afterEach(cleanup);

describe('TimeZoneField', () => {
  // Each search has its own test. One open plus one search is the whole cost of a test, so a slow
  // machine cannot push the three searches of a single test past the 5 s timeout.
  it('filters the list by city', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    await pasteQuery(screen.getByRole('combobox', { name: 'Time zones' }), 'jakarta');
    expect(screen.getByText('(UTC+07:00) Jakarta', { exact: false })).toBeTruthy();
  });

  it('filters the list by abbreviation', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    await pasteQuery(screen.getByRole('combobox', { name: 'Time zones' }), 'WIB');
    expect(screen.getByText('(UTC+07:00) Jakarta', { exact: false })).toBeTruthy();
  });

  it('says so when nothing matches', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    await pasteQuery(screen.getByRole('combobox', { name: 'Time zones' }), 'zzz-no-match');
    expect(screen.getByText('No time zone matches.')).toBeTruthy();
  });

  it('selects with the keyboard and reports the IANA id', async () => {
    const seen: Array<string | null> = [];
    render(<Harness initial={null} onSpy={(next) => seen.push(next)} />);
    await openPicker();
    await pasteQuery(screen.getByRole('combobox', { name: 'Time zones' }), 'jakarta');
    // cmdk highlights the first match as the search changes, so Enter picks it.
    await userEvent.keyboard('{Enter}');
    expect(seen).toEqual(['Asia/Jakarta']);
  });

  it('picks the named city with Enter when the search is a city another zone also contains', async () => {
    const seen: Array<string | null> = [];
    render(<Harness initial={null} onSpy={(next) => seen.push(next)} />);
    await openPicker();
    await pasteQuery(screen.getByRole('combobox', { name: 'Time zones' }), 'Tokyo');
    expect((await screen.findAllByRole('option'))[0].textContent).toContain('Tokyo');
    await userEvent.keyboard('{Enter}');
    expect(seen).toEqual(['Asia/Tokyo']);
  });

  it('lists Los Angeles first for PST and Jakarta first for WIB', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    const input = screen.getByRole('combobox', { name: 'Time zones' });
    await pasteQuery(input, 'PST');
    expect((await screen.findAllByRole('option'))[0].textContent).toContain('Los Angeles');
    await userEvent.clear(input);
    await userEvent.paste('WIB');
    expect((await screen.findAllByRole('option'))[0].textContent).toContain('Jakarta');
  });

  it('lists half-hour offsets, and shows the empty text for text that matches nothing', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    const input = screen.getByRole('combobox', { name: 'Time zones' });
    await pasteQuery(input, '+05:30');
    const kolkata = (await screen.findAllByRole('option')).map((o) => o.textContent ?? '');
    expect(kolkata.some((text) => text.includes('Kolkata') || text.includes('Calcutta'))).toBe(true);
    await userEvent.clear(input);
    await userEvent.paste('zzzz');
    expect(await screen.findByText('No time zone matches.')).toBeTruthy();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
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

  it('shows a stored zone outside the list as its raw id, with no invented offset', async () => {
    render(<Harness initial="Foo/Bar_Baz" onSpy={() => {}} />);
    const trigger = document.querySelector('button[id$="-trigger"]') as HTMLElement;
    expect(trigger.textContent).toContain('Foo/Bar_Baz (unknown zone)');
    expect(trigger.textContent).not.toContain('UTC');
  });

  it('lists the detected zone once, under Detected, and not again under All time zones', async () => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    const pinned = document.querySelectorAll(`[data-value="detected:${detected}"]`);
    const inAll = document.querySelectorAll(`[data-value="${detected}"]`);
    expect(pinned.length).toBe(TIME_ZONES.includes(detected) ? 1 : 0);
    expect(inAll.length).toBe(0);
  });

  it('shows each zone once when searching the detected city', async () => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    const city = detected.split('/').pop()!.replace(/_/g, ' ');
    await pasteQuery(screen.getByRole('combobox', { name: 'Time zones' }), city);
    const rows = document.querySelectorAll(`[data-value="${detected}"], [data-value="detected:${detected}"]`);
    expect(rows.length).toBe(TIME_ZONES.includes(detected) ? 1 : 0);
  });

  it('marks the selected zone with a check', async () => {
    render(<Harness initial="Asia/Jakarta" onSpy={() => {}} />);
    await openPicker();
    const option = await screen.findByRole('option', { name: /Jakarta/ });
    expect(option.querySelector('svg')).not.toBeNull();
  });

  it('caps the popup to the space the viewport leaves and scrolls the list inside it (W2-15)', async () => {
    render(<Harness initial={null} onSpy={() => {}} />);
    await openPicker();
    const list = document.querySelector('[cmdk-list]') as HTMLElement;
    const popup = list.closest('[cmdk-root]')?.parentElement as HTMLElement;
    // Base UI sets --available-height on the positioner; the popup must never be taller than it,
    // and the list is the part that scrolls.
    expect(popup.className).toContain('max-h-[var(--available-height)]');
    expect(list.className).toContain('overflow-y-auto');
  });
});
