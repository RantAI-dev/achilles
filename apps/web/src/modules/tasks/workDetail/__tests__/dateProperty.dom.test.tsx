import { afterEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DatePicker } from '../../../../components/ui/date-picker';
import { PHONE_QUERY } from '../../../../lib/phone';
import { expectAbsent } from '../../../../test/expectAbsent';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';

const Harness: React.FC = () => {
  const [value, setValue] = useState('2026-12-02');
  return (
    <DatePicker
      variant="property"
      nameWithValue
      aria-label="Due date"
      value={value}
      todayIso="2026-12-02"
      formatLabel={(iso) => (iso === '2026-12-02' ? 'Today' : iso)}
      presets={[{ label: 'Tomorrow', value: '2026-12-03' }]}
      onValueChange={setValue}
    />
  );
};

const originalMatchMedia = window.matchMedia;
let browser: BrowserHistory | undefined;

afterEach(() => {
  cleanup();
  browser?.restore();
  browser = undefined;
  window.matchMedia = originalMatchMedia;
});

describe('Work date property', () => {
  it('names the button with the day it shows', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Due date: Today' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Tomorrow' }));
    await waitFor(() => screen.getByRole('button', { name: 'Due date: 2026-12-03' }));
  });

  it('closes the calendar with browser Back on a phone and stays on the page', async () => {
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
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Due date: Today' }));
    await screen.findByRole('grid');
    await browser.settle();
    await browser.back();
    await waitFor(() => expectAbsent(screen.queryByRole('grid')));
    expect(browser.address()).toBe('/tasks/item');
    expect(browser.depth()).toBe(1);
  });
});
