import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useMemo } from 'react';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { DeliverySurfaceProps, WorkDestination } from '../../workSurface';
import type { WorkTeams } from '../../workTeams/contract';
import { PortfolioSurface } from '../ui/PortfolioSurface';

let store: ReturnType<typeof useAchilles>;

const teams = {
  enabled: true,
  contexts: [{ key: 'product:ach', name: 'Achilles', canManage: true, archived: false }],
  links: [],
  contributors: [],
  myTeams: [],
  pinnedIds: [],
  focus: null,
  page: null,
  productProjects: () => [],
} as unknown as WorkTeams;

const Host: React.FC<{ open: (d: WorkDestination) => void }> = ({ open }) => {
  store = useAchilles();
  const props: DeliverySurfaceProps = useMemo(
    () => ({ teams, items: store.tasks, projects: store.projects, open, inContext: () => true }),
    [store.tasks, store.projects, open]
  );
  return <PortfolioSurface {...props} />;
};

const mount = (open: (d: WorkDestination) => void) =>
  render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <Host open={open} />
      </TooltipProvider>
    </AchillesProvider>
  );

// Focus as short text: comparing DOM nodes in a failed expect makes bun hang.
const focused = () => {
  const el = document.activeElement as HTMLElement | null;
  return `${el?.tagName}:${(el?.getAttribute('aria-label') ?? el?.textContent ?? '').slice(0, 40)}`;
};

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  }
});

afterEach(() => {
  act(() => resetAllStores());
});

describe('Portfolio project summary', () => {
  it('closes on Esc and gives the focus back to the project row', async () => {
    const user = userEvent.setup();
    mount(mock());
    await user.click(await screen.findByRole('button', { name: /Q4 Launch/ }));
    await screen.findByRole('complementary', { name: 'Q4 Launch summary' });
    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: 'Q4 Launch summary' })));
    await waitFor(() => expect(focused()).toMatch(/Q4 Launch/));
  });

  it('opens a cause in place of the summary, with the focus on the project row for the item to return to', async () => {
    const user = userEvent.setup();
    const open = mock();
    mount(open);
    await user.click(await screen.findByRole('button', { name: /Q4 Launch/ }));
    const peek = await screen.findByRole('complementary', { name: 'Q4 Launch summary' });
    const causes = within(within(peek).getByRole('region', { name: 'Why it is at risk' })).getAllByRole('button');
    await user.click(causes[0]);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'item' }));
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: 'Q4 Launch summary' })));
    expect(focused()).toMatch(/Q4 Launch/);
  });

  it('keeps the roadmap inside its panel, with the calendar Today badge', async () => {
    mount(mock());
    await screen.findByRole('button', { name: /Q4 Launch/ });
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    const roadmap = await screen.findByRole('table', { name: 'Project roadmap' });
    expect(roadmap.querySelector('[class*="--cal-today"]') !== null).toBe(true);
    const cells = within(roadmap).getAllByRole('cell');
    expect(cells.every((c) => c.className.includes('overflow-hidden'))).toBe(true);
    // Every label beside a short bar is capped to the room on its side.
    for (const label of roadmap.querySelectorAll<HTMLElement>('[role="cell"] > span.truncate')) expect(label.style.maxWidth).toMatch(/%$/);
  });
});
