// An agent's bound Spaces are matched against the server list: the grounded line names
// the Space as the server calls it, and a refused list leaves the workspace fallback.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { AgentsModule } from '../AgentsModule';
import {
  readerSetup,
  refused,
  renderOnDemo,
  tick,
} from '../../workspace/drive/__tests__/workspaceReadersHarness';

const TRIAGE_AGENT_ID = '0867769e-4e9f-5532-8d07-c1ba2f8df4f2';

afterEach(async () => {
  cleanup();
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(10);
});

function OpenTriage() {
  const { openAgent } = useAchilles();
  return (
    <button type="button" onClick={() => openAgent(TRIAGE_AGENT_ID, 'playground')}>
      Open triage agent
    </button>
  );
}

function mount(setup: ReturnType<typeof readerSetup>) {
  window.localStorage.removeItem('achilles:workspace:v1');
  renderOnDemo(setup, (
    <>
      <OpenTriage />
      <AgentsModule />
    </>
  ));
}

describe('agent scope Spaces from the server', () => {
  it('the grounded line names the Space as the server lists it', async () => {
    const setup = readerSetup();
    mount(setup);
    await userEvent.click(screen.getByRole('button', { name: 'Open triage agent' }));
    await waitFor(() =>
      expect(document.body.textContent).toContain('Grounded in Engineering,')
    );
  });

  it('a refused Spaces list leaves the authorized-workspace fallback', async () => {
    const setup = readerSetup((path) =>
      path.includes('/v1/workspace/spaces') ? refused(404) : null
    );
    mount(setup);
    await userEvent.click(screen.getByRole('button', { name: 'Open triage agent' }));
    // The bound Space is gone from the preview; its bound projects remain.
    await waitFor(() =>
      expect(document.body.textContent).toContain('Grounded in Q4 Launch, Website Redesign')
    );
    expect(document.body.textContent).not.toContain('Grounded in Engineering,');
  });
});
