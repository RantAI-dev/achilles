import { describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expectAbsent } from '../../../../test/expectAbsent';
import { PropertyPicker, type PickOption } from '../PropertyPicker';

const PEOPLE: PickOption[] = ['Alex Morgan', 'Jordan Lee', 'Priya Shah', 'Sam Ortiz', 'Mina Park', 'Leo Brandt', 'Ana Costa', 'Kai Sato', 'Noor Aziz'].map(
  (name, index) => ({ value: `u${index}`, label: name }),
);

const Harness: React.FC<{ options: PickOption[]; start: string }> = ({ options, start }) => {
  const [value, setValue] = useState(start);
  return (
    <>
      <PropertyPicker label="Assignee" value={value} options={options} onChange={setValue} />
      <output data-testid="value">{value}</output>
    </>
  );
};

describe('PropertyPicker', () => {
  it('opens an app list instead of a browser dropdown and picks with a click', async () => {
    render(<Harness options={PEOPLE.slice(0, 3)} start="u0" />);
    const trigger = screen.getByRole('combobox', { name: 'Assignee' });
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.textContent).toBe('Alex Morgan');
    fireEvent.click(trigger);
    const list = await screen.findByRole('listbox', { name: 'Assignee' });
    expect(within(list).getByRole('option', { name: 'Alex Morgan' }).getAttribute('aria-selected')).toBe('true');
    expectAbsent(screen.queryByRole('textbox', { name: 'Search assignee' }));
    fireEvent.click(within(list).getByRole('option', { name: 'Priya Shah' }));
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u2');
  });

  it('searches a long list and picks the highlighted match with Enter', async () => {
    render(<Harness options={PEOPLE} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Assignee' }));
    const search = await screen.findByRole('textbox', { name: 'Search assignee' });
    fireEvent.change(search, { target: { value: 'ka' } });
    const list = screen.getByRole('listbox', { name: 'Assignee' });
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual(['Kai Sato']);
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u7');
  });

  it('moves through the list with the arrow keys', async () => {
    render(<Harness options={PEOPLE} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Assignee' }));
    const search = await screen.findByRole('textbox', { name: 'Search assignee' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u2');
  });
});
