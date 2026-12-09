// The Copilot pill is fixed at the bottom of the window above the call view, so the call bar
// must sit above it whenever the pill can show. happy-dom has no layout: the padding class is
// the behaviour.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { DEFAULT_STAGE_VIEW } from '../../meetings/stage/stageLayout';
import { CallFullView } from '../CallFullView';
import { barOf, fakeMediaSession, recorder, twoPeopleSnapshot, userOf } from './callViewFixtures';

afterEach(() => {
  cleanup();
});

function mount(wrap: (node: ReactNode) => ReactNode) {
  render(
    wrap(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <CallFullView
          title="Jordan Lee"
          elapsed="02:30"
          snapshot={twoPeopleSnapshot()}
          userOf={userOf}
          stage={DEFAULT_STAGE_VIEW}
          onStageChange={recorder()}
          bar={barOf(fakeMediaSession())}
          onMinimize={recorder()}
          placement="body"
          ringing={false}
        />
      </AchillesProvider>
    )
  );
  const hangUp = screen.getByRole('button', { name: 'Hang up' });
  const footer = hangUp.closest('footer');
  if (!footer) throw new Error('no footer');
  return footer.className.split(/\s+/);
}

describe('CallFullView over the whole window', () => {
  it('lifts the bar above the Copilot pill when Copilot is available', () => {
    expect(mount((node) => node)).toContain('pb-17');
  });

  it('keeps the bar at the bottom edge when there is no Copilot pill', () => {
    const classes = mount((node) => (
      <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
        {node}
      </AccessProvider>
    ));
    expect(classes).not.toContain('pb-17');
  });
});
