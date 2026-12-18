// The embedded Base in a doc or deck is read from the server by id: a Base the sample data
// has never heard of shows under its server title, and a refused read shows the screen's
// unavailable state instead of the sample title.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { workspaceKeys } from '../../../../api/queries/workspaceKeys';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { WorkspaceAsset } from '../../../../types/achilles';
import { DocView } from '../../views/DocView';
import { SlideView } from '../../views/SlideView';
import { ROADMAP_ID, readerSetup, refused, renderOnDemo, tick } from './workspaceReadersHarness';

const seedDoc: WorkspaceAsset = {
  id: '5006adc9-ab6f-58c6-9997-b44aacfa4ef0',
  title: 'Q4 Product Launch Plan',
  type: 'doc',
  folder: 'Product',
  driveSection: 'shared-drives',
  ownerId: '94bcde57-5863-5a56-8dac-48bc39c90cef',
  updatedAt: '2026-01-01T00:00:00.000Z',
  starred: false,
  linkAccess: 'org',
  disableDownload: false,
  guests: [],
  description: 'Launch checklist.',
};
const seedDeck: WorkspaceAsset = {
  ...seedDoc,
  id: '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af',
  title: 'Q4 Team Kickoff Deck',
  type: 'slide',
};

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('embedded Base from the server', () => {
  it('doc: a Base created on the server shows under its server title', async () => {
    const setup = readerSetup();
    const baseId = await setup.createAsset('base', 'Server Only Base');
    renderOnDemo(setup, (
      <DocView asset={{ ...seedDoc, embeddedBaseId: baseId }} canEdit canComment />
    ));
    expect(await screen.findByText(/Embedded Base · Server Only Base/)).toBeTruthy();
    expect(screen.queryAllByText(/Embedded Base · Product Roadmap/)).toHaveLength(0);
  });

  it('doc: a refused Base shows unavailable, never the sample title', async () => {
    const setup = readerSetup((path) =>
      path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(404) : null
    );
    renderOnDemo(setup, (
      <DocView asset={{ ...seedDoc, embeddedBaseId: ROADMAP_ID }} canEdit canComment />
    ));
    expect(await screen.findByText('Embedded Base unavailable.')).toBeTruthy();
    expect(screen.queryAllByText(/Embedded Base ·/)).toHaveLength(0);
  });

  it('deck: a Base created on the server badges the first slide', async () => {
    const setup = readerSetup();
    const baseId = await setup.createAsset('base', 'Server Slide Base');
    renderOnDemo(setup, (
      <SlideView asset={{ ...seedDeck, embeddedBaseId: baseId }} canEdit />
    ));
    expect(await screen.findByText('Server Slide Base')).toBeTruthy();
  });

  it('deck: a refused Base keeps the generic highlights slide', async () => {
    const setup = readerSetup((path) =>
      path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(403) : null
    );
    renderOnDemo(setup, (
      <SlideView asset={{ ...seedDeck, embeddedBaseId: ROADMAP_ID }} canEdit />
    ));
    await userEvent.click(screen.getByRole('button', { name: /Delivery & Milestone Snapshot/ }));
    expect(await screen.findByText('Shared Delivery Focus')).toBeTruthy();
    expect(screen.queryAllByText('Product Roadmap')).toHaveLength(0);
    expect(screen.queryAllByText(/Roadmap Stage Distribution/)).toHaveLength(0);
  });

  it('doc: a refused refetch hides an embed a good read showed', async () => {
    let refusing = false;
    const setup = readerSetup((path) =>
      refusing && path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(404) : null
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderOnDemo(
      setup,
      <DocView asset={{ ...seedDoc, embeddedBaseId: ROADMAP_ID }} canEdit canComment />,
      { client }
    );
    expect(await screen.findByText(/Embedded Base · Product Roadmap/)).toBeTruthy();
    refusing = true;
    await client.invalidateQueries({ queryKey: workspaceKeys.assets(0) });
    expect(await screen.findByText('Embedded Base unavailable.')).toBeTruthy();
    await waitFor(() => expect(screen.queryAllByText(/Embedded Base ·/)).toHaveLength(0));
  });

  it('doc: without the workspace door the embed is unavailable, not loading forever', async () => {
    const setup = readerSetup();
    renderOnDemo(
      setup,
      <DocView asset={{ ...seedDoc, embeddedBaseId: ROADMAP_ID }} canEdit canComment />,
      { config: { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' }, capabilities: [] }
    );
    expect(await screen.findByText('Embedded Base unavailable.')).toBeTruthy();
    expect(screen.queryAllByText('Loading embedded Base…')).toHaveLength(0);
  });

  it('deck: without the workspace door there is no loading slide, only the generic one', async () => {
    const setup = readerSetup();
    renderOnDemo(
      setup,
      <SlideView asset={{ ...seedDeck, embeddedBaseId: ROADMAP_ID }} canEdit />,
      { config: { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' }, capabilities: [] }
    );
    await userEvent.click(screen.getByRole('button', { name: /Delivery & Milestone Snapshot/ }));
    expect(await screen.findByText('Shared Delivery Focus')).toBeTruthy();
    expect(screen.queryAllByText('Loading linked Base…')).toHaveLength(0);
  });
});
