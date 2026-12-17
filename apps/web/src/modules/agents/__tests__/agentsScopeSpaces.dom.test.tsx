// An agent's bound Spaces are matched against the server list: the grounded line names
// the Space as the server calls it, and a refused list leaves the workspace fallback.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { AgentsModule } from '../AgentsModule';
import { AgentSourceRow } from '../AgentSourceRow';
import {
  ROADMAP_ID,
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

describe('audit source rows from the server', () => {
  it('a file created on the server labels the row and opens', async () => {
    const setup = readerSetup();
    const assetId = await setup.createAsset('doc', 'Server Source Doc');
    let opened: string | null = null;
    renderOnDemo(setup, <AgentSourceRow assetId={assetId} onOpen={(id) => { opened = id; }} />);
    expect(await screen.findByText('Server Source Doc')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(opened).toBe(assetId);
  });

  it('a refused file shows Restricted source, no sample title, no Open button', async () => {
    const setup = readerSetup((path) =>
      path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(404) : null
    );
    renderOnDemo(setup, <AgentSourceRow assetId={ROADMAP_ID} onOpen={() => {}} />);
    expect(await screen.findByText('Restricted source')).toBeTruthy();
    expect(screen.queryAllByText('Product Roadmap')).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Open' })).toHaveLength(0);
  });

  it('a 500 read says it could not load, not restricted', async () => {
    const setup = readerSetup((path) =>
      path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(500) : null
    );
    renderOnDemo(setup, <AgentSourceRow assetId={ROADMAP_ID} onOpen={() => {}} />);
    expect(await screen.findByText('Couldn’t load this file.')).toBeTruthy();
    expect(screen.queryAllByText('Restricted source')).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Open' })).toHaveLength(0);
  });

  it('without the workspace door the row is restricted, not loading', async () => {
    const setup = readerSetup();
    renderOnDemo(setup, <AgentSourceRow assetId={ROADMAP_ID} onOpen={() => {}} />, {
      config: { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' },
      capabilities: [],
    });
    expect(await screen.findByText('Restricted source')).toBeTruthy();
    expect(screen.queryAllByText('Loading source…')).toHaveLength(0);
  });
});
