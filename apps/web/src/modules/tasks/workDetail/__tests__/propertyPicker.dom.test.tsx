import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expectAbsent } from '../../../../test/expectAbsent';
import { PHONE_QUERY } from '../../../../lib/phone';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';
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
    const trigger = screen.getByRole('combobox', { name: 'Assignee: Alex Morgan' });
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.textContent).toBe('Alex Morgan');
    fireEvent.click(trigger);
    const list = await screen.findByRole('listbox', { name: 'Assignee' });
    expect(within(list).getByRole('option', { name: 'Alex Morgan' }).getAttribute('aria-selected')).toBe('true');
    expectAbsent(screen.queryByRole('combobox', { name: 'Search assignee' }));
    fireEvent.click(within(list).getByRole('option', { name: 'Priya Shah' }));
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u2');
  });

  it('searches a long list and picks the highlighted match with Enter', async () => {
    render(<Harness options={PEOPLE} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: /^Assignee:/ }));
    const search = await screen.findByRole('combobox', { name: 'Search assignee' });
    fireEvent.change(search, { target: { value: 'ka' } });
    const list = screen.getByRole('listbox', { name: 'Assignee' });
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual(['Kai Sato']);
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u7');
  });

  it('moves through the list with the arrow keys', async () => {
    render(<Harness options={PEOPLE} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: /^Assignee:/ }));
    const search = await screen.findByRole('combobox', { name: 'Search assignee' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u2');
  });

  it('names its popup and jumps with Home, End and a first letter in a short list', async () => {
    render(<Harness options={PEOPLE.slice(0, 6)} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Assignee: Alex Morgan' }));
    const list = await screen.findByRole('listbox', { name: 'Assignee' });
    expect(list.closest('[role="dialog"]')?.getAttribute('aria-label')).toBe('Assignee');
    const activeName = () => document.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.textContent;
    fireEvent.keyDown(list, { key: 'End' });
    expect(activeName()).toBe('Leo Brandt');
    fireEvent.keyDown(list, { key: 'Home' });
    expect(activeName()).toBe('Alex Morgan');
    fireEvent.keyDown(list, { key: 'p' });
    expect(activeName()).toBe('Priya Shah');
    fireEvent.keyDown(list, { key: 'Enter' });
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(screen.getByTestId('value').textContent).toBe('u2');
    screen.getByRole('combobox', { name: 'Assignee: Priya Shah' });
  });

  it('opens a bottom sheet with the same list on a phone', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({
        matches: query === PHONE_QUERY,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    try {
      render(<Harness options={PEOPLE.slice(0, 3)} start="u0" />);
      fireEvent.click(screen.getByRole('combobox', { name: 'Assignee: Alex Morgan' }));
      const sheet = await screen.findByRole('dialog');
      expect(within(sheet).getByRole('heading', { name: 'Assignee' })).toBeTruthy();
      fireEvent.click(within(sheet).getByRole('option', { name: 'Jordan Lee' }));
      await waitFor(() => expect(screen.getByTestId('value').textContent).toBe('u1'));
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('PropertyPicker sheet on a phone', () => {
  const original = window.matchMedia;
  let browser: BrowserHistory;
  const focused = () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? '';

  beforeEach(() => {
    window.matchMedia = ((query: string) =>
      ({
        matches: query === PHONE_QUERY,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    browser = installBrowserHistory('/tasks', '/tasks/item');
  });

  afterEach(() => {
    cleanup();
    browser.restore();
    window.matchMedia = original;
  });

  it('opens a long list without putting the focus in search, and gives it back to the field after a pick', async () => {
    render(<Harness options={PEOPLE} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Assignee: Alex Morgan' }));
    const sheet = await screen.findByRole('dialog');
    const search = within(sheet).getByRole('combobox', { name: 'Search assignee' });
    await browser.settle();
    expect(focused() === 'Search assignee').toBe(false);
    expect(document.activeElement === search).toBe(false);
    fireEvent.click(within(sheet).getByRole('option', { name: 'Kai Sato' }));
    await waitFor(() => expect(screen.getByTestId('value').textContent).toBe('u7'));
    await waitFor(() => expect(focused()).toBe('Assignee: Kai Sato'));
  });

  it('gives the focus back to the field when Esc closes the sheet', async () => {
    render(<Harness options={PEOPLE.slice(0, 3)} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Assignee: Alex Morgan' }));
    const sheet = await screen.findByRole('dialog');
    await browser.settle();
    fireEvent.keyDown(sheet, { key: 'Escape' });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    await waitFor(() => expect(focused()).toBe('Assignee: Alex Morgan'));
  });

  it('closes with browser Back, stays on the item and gives the focus back', async () => {
    render(<Harness options={PEOPLE.slice(0, 3)} start="u0" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Assignee: Alex Morgan' }));
    await screen.findByRole('dialog');
    await browser.settle();
    await browser.back();
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(browser.address()).toBe('/tasks/item');
    await waitFor(() => expect(focused()).toBe('Assignee: Alex Morgan'));
  });
});
