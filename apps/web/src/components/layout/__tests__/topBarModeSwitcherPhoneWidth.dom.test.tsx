// At 390 px the demo-door switcher is icon-only, so it fits beside the breadcrumb and the right-hand
// buttons. Each button keeps its name through aria-label and title. The labels show from sm up.
import { afterEach, describe, expect, it } from 'bun:test';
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

describe('TopBar demo-door switcher at a phone width', () => {
  it('gives both switcher buttons an accessible name and a title, and hides their labels below sm', () => {
    mountTopBar(['docs', 'copilot']);

    const prototype = screen.getByRole('button', { name: 'Live Prototype' });
    expect(prototype.getAttribute('title')).toBe('Live Prototype');
    expect(within(prototype).getByText('Live Prototype').className).toBe('hidden sm:inline');

    const docs = screen.getByRole('button', { name: 'Requirements & Architecture' });
    expect(docs.getAttribute('title')).toBe('Requirements & Architecture');
    expect(within(docs).getByText('Requirements & Architecture').className).toBe('hidden sm:inline');
  });

  it('keeps the Copilot button named while its label hides below sm', () => {
    mountTopBar(['docs', 'copilot']);

    const copilot = screen.getByRole('button', { name: 'Copilot' });
    expect(within(copilot).getByText('Copilot').className).toBe('hidden sm:inline');
  });
});
