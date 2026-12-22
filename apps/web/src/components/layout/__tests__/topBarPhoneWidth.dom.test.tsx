// The top bar on a 390 px phone: search and Copilot shrink to icons but keep their names, and the
// demo-door switcher is no longer in the bar (the docs viewer opens from the profile menu).
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { cleanup, render, screen, within } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { TooltipProvider } from '../../ui/tooltip';
import { TopBar } from '../TopBar';

function mountTopBar(features: string[]) {
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={features} migrated={features}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <TopBar />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('TopBar at a phone width', () => {
  it('has no demo-door switcher, even when docs is reachable', () => {
    mountTopBar(['docs', 'copilot']);
    expectAbsent(screen.queryByRole('button', { name: 'Live Prototype' }));
    expectAbsent(screen.queryByRole('button', { name: 'Requirements & Architecture' }));
  });

  it('keeps the search and Copilot buttons named while their labels hide', () => {
    mountTopBar(['search', 'copilot']);

    // Search is an icon at every width, so its name lives only in a screen-reader label.
    const search = screen.getByRole('button', { name: /^Search or jump to/ });
    expect(within(search).getByText('Search or jump to…').className).toBe('sr-only');

    const copilot = screen.getByRole('button', { name: /^Copilot/ });
    expect(within(copilot).getByText('Copilot').className).toBe('max-sm:sr-only');
  });
});
