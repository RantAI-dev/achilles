import { afterEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SEED_USERS } from '../../../../data/seedData';
import { PHONE_QUERY } from '../../../../lib/phone';
import { expectAbsent } from '../../../../test/expectAbsent';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';
import { InspectorWatchers } from '../InspectorWatchers';

const Harness: React.FC<{ start: string[] }> = ({ start }) => {
  const [ids, setIds] = useState(start);
  return <InspectorWatchers watcherIds={ids} users={SEED_USERS} readOnly={false} onChange={setIds} />;
};

const originalMatchMedia = window.matchMedia;
let browser: BrowserHistory | undefined;

afterEach(() => {
  cleanup();
  browser?.restore();
  browser = undefined;
  window.matchMedia = originalMatchMedia;
});

describe('Work watchers', () => {
  it('counts the faces past three as +N, so the + button stays in the row', async () => {
    expect(SEED_USERS.length >= 8).toBe(true);
    const eight = SEED_USERS.slice(0, 8).map((user) => user.id);
    render(<Harness start={eight} />);
    const faces = screen.getByRole('list', { name: 'Watchers' });
    const items = within(faces).getAllByRole('listitem');
    expect(items.length).toBe(4);
    expect(items[3].textContent).toBe('+5');
    expect(items[3].getAttribute('aria-label')).toBe(`5 more: ${SEED_USERS.slice(3, 8).map((user) => user.name).join(', ')}`);
    fireEvent.click(screen.getByRole('button', { name: 'Change watchers' }));
    const list = await screen.findByRole('listbox', { name: 'Watchers' });
    expect(list.closest('[role="dialog"]')?.getAttribute('aria-label')).toBe('Watchers');
  });

  it('shows every face while they fit', () => {
    render(<Harness start={SEED_USERS.slice(0, 4).map((user) => user.id)} />);
    const items = within(screen.getByRole('list', { name: 'Watchers' })).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('title'))).toEqual(SEED_USERS.slice(0, 4).map((user) => user.name));
  });

  it('closes the people list with browser Back on a phone and stays on the item', async () => {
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
    render(<Harness start={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add watchers' }));
    await screen.findByRole('listbox', { name: 'Watchers' });
    await browser.settle();
    await browser.back();
    await waitFor(() => expectAbsent(screen.queryByRole('listbox', { name: 'Watchers' })));
    expect(browser.address()).toBe('/tasks/item');
  });
});
