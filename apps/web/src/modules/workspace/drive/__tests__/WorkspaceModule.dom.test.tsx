// Pins how the Drive page (the Workspace module) behaves on the demo door with the API lists:
// the landing section is Recent, merged on the server, and search and the type filter are
// server queries (debounced), not browser filters.
import { describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';

// The demo door's Recent merge for the default user (the org owner, who views every Space):
// the one My Drive file, plus every file in the listed Spaces. Shared with Me answers empty
// on the demo door today.
const RECENT_TITLES = [
  'Personal Q1 Leadership Scratchpad',
  'Employee handbook',
  '2026 budget assumptions',
  'Team Onboarding Guide',
  '2027 strategy draft',
  'HR Compensation Guidelines',
  'Q4 Executive Strategy & M&A Brief',
  'Platform architecture overview',
  'Release tracker',
  'Q4 Product Launch Plan',
  'Q4 Team Kickoff Deck',
  'Product Roadmap',
  'Q4 Marketing Budget',
  'Northstar Enterprise Pilot Scope & SAML Guide',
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

/** The body rows of the list table. */
async function listRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('row').slice(1);
}

describe('Drive page on the demo door', () => {
  it('lists Recent, merged from My Drive and the Spaces, with no repeats', async () => {
    mountDrive();
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Recent');
    const rows = await listRows();
    expect(rows.length).toBe(RECENT_TITLES.length);
    expect(new Set(rows.map((r) => r.textContent)).size).toBe(rows.length);
    for (const title of RECENT_TITLES) {
      expect(rows.some((row) => (row.textContent ?? '').includes(title))).toBe(true);
    }
  });

  it('filters by the search text, sent to the server after a pause', async () => {
    mountDrive();
    await listRows();
    await userEvent.type(screen.getByRole('textbox', { name: 'Search files...' }), 'Kickoff');
    await screen.findByText('Q4 Team Kickoff Deck');
    await waitFor(async () => {
      expect((await listRows()).length).toBe(1);
    });
  });

  it('shows the no-match message with Clear filters when nothing matches', async () => {
    mountDrive();
    await listRows();
    await userEvent.type(screen.getByRole('textbox', { name: 'Search files...' }), 'no-such-file-xyz');
    expect(await screen.findByText('No files match your filters.')).toBeTruthy();
    expectAbsent(screen.queryByRole('table'));
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect((await listRows()).length).toBe(RECENT_TITLES.length);
  });

  it('filters by kind with the type select, on the server', async () => {
    mountDrive();
    await listRows();
    await userEvent.click(screen.getByRole('combobox', { name: 'Filter by file type' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Sheets' }));
    await waitFor(async () => {
      expect((await listRows()).length).toBe(2);
    });
    const rows = await listRows();
    const text = rows.map((r) => r.textContent ?? '').join('\n');
    expect(text).toContain('2026 budget assumptions');
    expect(text).toContain('Q4 Marketing Budget');
  });

  it('switches between the list and the grid with the layout toggle', async () => {
    mountDrive();
    await listRows();
    expect(screen.getByRole('button', { name: 'List' }).getAttribute('aria-pressed')).toBe('true');

    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(screen.getByRole('button', { name: 'Grid' }).getAttribute('aria-pressed')).toBe('true');
    expectAbsent(screen.queryByRole('table'));
    const cards = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(new Set(cards)).toEqual(new Set(RECENT_TITLES));
    expect(cards.length).toBe(RECENT_TITLES.length);

    await userEvent.click(screen.getByRole('button', { name: 'List' }));
    expect((await listRows()).length).toBe(RECENT_TITLES.length);
  });

  it('lists Upload files, then the New menu items in today\'s order', async () => {
    mountDrive();
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => (item.textContent ?? '').trim())).toEqual([
      'Upload files',
      // The demo builds no import, so the item is there and disabled.
      'Import a Word documentNeeds a server',
      'Document',
      'Spreadsheet',
      'Presentation',
      'Form',
      'Base',
    ]);
  });
});
