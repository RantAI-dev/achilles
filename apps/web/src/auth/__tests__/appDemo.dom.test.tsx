// The Vercel door: with VITE_API_MODE unset, App opens straight on the full demo shell.
import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import { App } from '../../App';
import { expectAbsent } from '../../test/expectAbsent';
import { tick } from './fakeServer';

const MODULE_LABELS = ['Home', 'Agents', 'Chat', 'Mail', 'Calendar', 'Meetings', 'Workspace', 'Tasks', 'Approvals', 'Contacts', 'Admin'];

afterEach(async () => {
  await tick(20);
});

describe('App in demo mode', () => {
  it('renders the shell on the first render, with every module, no session check and no redirect', () => {
    expect(import.meta.env.VITE_API_MODE ?? '').toBe('');
    window.history.replaceState(null, '', '/');
    render(<App />);
    expectAbsent(screen.queryByText('Checking your session…'));
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    const labels = within(nav)
      .queryAllByRole('button')
      // The rail is icon-only; an item with unread messages is named "Chat, 12 unread".
      .map((b) => (b.getAttribute('aria-label') ?? '').replace(/, [\d,]+ unread$/, ''));
    for (const label of MODULE_LABELS) expect(labels).toContain(label);
    expect(window.location.pathname).toBe('/');
  });
});
