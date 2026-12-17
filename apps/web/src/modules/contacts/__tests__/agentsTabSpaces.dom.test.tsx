// The Contacts agents tab counts an agent's bound Spaces from the server list: a Space
// created on the server counts as a source, and a refused list leaves the fallback.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { SEED_AGENTS } from '../../../data/seedData';
import { resetAllStores } from '../../../store/resetRegistry';
import { ContactsAgentsTab } from '../ContactsAgentsTab';
import {
  readerSetup,
  refused,
  renderOnDemo,
  tick,
} from '../../workspace/drive/__tests__/workspaceReadersHarness';

const triage = SEED_AGENTS.find((a) => a.id === '0867769e-4e9f-5532-8d07-c1ba2f8df4f2')!;

afterEach(async () => {
  cleanup();
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(10);
});

function mount(setup: ReturnType<typeof readerSetup>, spaceId: string) {
  window.localStorage.removeItem('achilles:workspace:v1');
  const agent = { ...triage, knowledgeSpaceIds: [spaceId], knowledgeProjectIds: [] };
  renderOnDemo(setup, (
    <ContactsAgentsTab agents={[agent]} search="" isGuest={false} guestCollaboratorIds={null} />
  ));
}

describe('Contacts agents bound Spaces from the server', () => {
  it('a Space created on the server counts as one source', async () => {
    const setup = readerSetup();
    const spaceId = await setup.createSpace({
      name: 'Server Only Space',
      visibility: 'company',
      description: 'Made on server',
    });
    mount(setup, spaceId);
    expect(await screen.findByText(/1 source/)).toBeTruthy();
  });

  it('a refused Spaces list leaves the workspace fallback', async () => {
    const setup = readerSetup((path) =>
      path.includes('/v1/workspace/spaces') ? refused(404) : null
    );
    const spaceId = await setup.createSpace({
      name: 'Server Only Space',
      visibility: 'company',
      description: 'Made on server',
    });
    mount(setup, spaceId);
    await waitFor(() =>
      expect(setup.recorded.some((p) => p.includes('/v1/workspace/spaces'))).toBe(true)
    );
    await tick(150);
    expect(screen.queryAllByText(/1 source/)).toHaveLength(0);
    expect(screen.getByText(/· Workspace ·/)).toBeTruthy();
  });
});
