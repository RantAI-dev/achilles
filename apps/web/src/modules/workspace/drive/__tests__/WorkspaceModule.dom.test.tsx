// Pins how the Drive page (the Workspace module) behaves on the demo door today. It is written
// against the unsplit WorkspaceModule and must pass unchanged after the split into drive/.
import { describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';

// The seed assets the default user sees in "All Files", in the order the seed lists them. Three
// My Drive files that belong to other people are not in it: a My Drive file is visible only to its owner.
const DEFAULT_TITLES = [
  'Q4 Product Launch Plan',
  'Team Onboarding Guide',
  'Q4 Marketing Budget',
  'Q4 Team Kickoff Deck',
  'Customer Feedback Survey',
  'Product Roadmap',
  'Customer Feedback Tracker',
  'HR Compensation Guidelines',
  'Q4 Executive Strategy & M&A Brief',
  'Northstar Enterprise Pilot Scope & SAML Guide',
  'Personal Q1 Leadership Scratchpad',
];

function mountDrive() {
  window.history.replaceState(null, '', '/workspace');
  return render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
}

/** The body rows of the list table. Each row's text starts with its title, then its location. */
async function listRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('row').slice(1);
}

describe('Drive page on the demo door', () => {
  it('lists the seed assets of All Files in list view, in seed order', async () => {
    mountDrive();
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('All Files');
    const rows = await listRows();
    expect(rows.length).toBe(DEFAULT_TITLES.length);
    rows.forEach((row, i) => {
      expect((row.textContent ?? '').startsWith(DEFAULT_TITLES[i])).toBe(true);
    });
  });

  it('filters the list by title as the search box changes', async () => {
    mountDrive();
    await listRows();
    await userEvent.type(screen.getByRole('textbox', { name: 'Search files...' }), 'Kickoff');
    const rows = await listRows();
    expect(rows.length).toBe(1);
    expect((rows[0].textContent ?? '').startsWith('Q4 Team Kickoff Deck')).toBe(true);
  });

  it('shows the empty message when nothing matches', async () => {
    mountDrive();
    await listRows();
    await userEvent.type(screen.getByRole('textbox', { name: 'Search files...' }), 'no-such-file-xyz');
    expect(
      await screen.findByText('No files match this view. Try clearing your filter or switching folders.')
    ).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('filters by kind with the type select', async () => {
    mountDrive();
    await listRows();
    await userEvent.click(screen.getByRole('combobox', { name: 'Filter by file type' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Sheets' }));
    const rows = await listRows();
    expect(rows.length).toBe(1);
    expect((rows[0].textContent ?? '').startsWith('Q4 Marketing Budget')).toBe(true);
  });

  it('switches between the list and the grid with the layout toggle', async () => {
    mountDrive();
    await listRows();
    expect(screen.getByRole('button', { name: 'List' }).getAttribute('aria-pressed')).toBe('true');

    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(screen.getByRole('button', { name: 'Grid' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('table')).toBeNull();
    const cards = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(cards).toEqual(DEFAULT_TITLES);

    await userEvent.click(screen.getByRole('button', { name: 'List' }));
    expect((await listRows()).length).toBe(DEFAULT_TITLES.length);
  });

  it('lists the New menu items in today\'s order', async () => {
    mountDrive();
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => (item.textContent ?? '').trim())).toEqual([
      'Document',
      'Spreadsheet',
      'Presentation',
      'Form',
      'Base',
    ]);
  });
});
