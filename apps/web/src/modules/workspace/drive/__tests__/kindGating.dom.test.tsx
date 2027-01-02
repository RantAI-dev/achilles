// One file kind at a time (W4-2w): each editor has its own key, so a door that does not back a kind
// hides its create entries, shows a card instead of its editor, and says when an editor is a prototype.
import { afterEach, describe, expect, it } from 'bun:test';
import { useEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { HomeModule } from '../../../home/HomeModule';
import {
  createBulkFiles,
  driveRuntime,
  mountDrive,
  resetDemo,
  type DemoRewrite,
} from './demoDriveHarness';

const LAUNCH_PLAN_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const DECK_ID = '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af';
const CANT_OPEN = "This file can't be opened here yet.";

/** The server door with only the Workspace module itself backed: every file kind is hidden. */
const WORKSPACE_ONLY = { capabilities: ['workspace'], migrated: ['workspace'] };

afterEach(() => {
  cleanup();
  resetDemo();
});

/** Asks for the Base template dialog inside the providers; the shell's own palette opens by keyboard. */
function OpenBaseModal() {
  const { setBaseTemplateModalOpen } = useAchilles();
  useEffect(() => {
    setBaseTemplateModalOpen(true);
  }, [setBaseTemplateModalOpen]);
  return null;
}

/** Hands the test a way to open one file by id, for files the Recent list may not show. */
let openAsset: ((id: string) => void) | null = null;
function AssetOpener() {
  openAsset = useAchilles().setActiveAssetId;
  return null;
}

describe('file kinds without an editor', () => {
  it('the Drive New menu lists only the kinds the viewer may use, and offers only Upload when none remain', async () => {
    const uploadOnly = mountDrive(driveRuntime([]), { access: WORKSPACE_ONLY });
    await screen.findByText('Q4 Product Launch Plan');
    // No kind is creatable here, so Upload is all New offers; it keeps the menu rendered.
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    const uploadItems = await screen.findAllByRole('menuitem');
    expect(uploadItems.map((item) => item.textContent?.trim())).toEqual(['Upload files']);
    await userEvent.keyboard('{Escape}');
    uploadOnly.unmount();

    mountDrive(driveRuntime([]), {
      access: {
        capabilities: ['workspace', 'workspace.doc'],
        migrated: ['workspace', 'workspace.doc'],
      },
    });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    // A document stays closed even where its editor is backed, so Upload is all that remains.
    expect(items.map((item) => item.textContent?.trim())).toEqual(['Upload files']);
    expect(screen.getByRole('menu').querySelectorAll('.border-t')).toHaveLength(0);
  });

  it('Home, the palette and the Base dialog offer no closed kind, and the Base by its capability', async () => {
    const palette = mountDrive(driveRuntime([]), {
      access: {
        capabilities: ['search', 'workspace', 'workspace.doc', 'workspace.base'],
        migrated: ['search', 'workspace', 'workspace.doc', 'workspace.base'],
      },
      extra: <OpenBaseModal />,
    });
    await userEvent.keyboard('{Meta>}k{/Meta}');
    expect(await screen.findByPlaceholderText(/Search Agents, Docs/)).toBeTruthy();
    expect(screen.queryAllByText('New Document')).toHaveLength(0);
    expect(screen.getAllByText('New Base').length).toBeGreaterThan(0);
    expect(screen.getByText('Create Base')).toBeTruthy();
    expect(screen.queryAllByText('New Spreadsheet')).toHaveLength(0);
    expect(screen.queryAllByText('New Presentation')).toHaveLength(0);
    expect(screen.queryAllByText('New Form')).toHaveLength(0);
    palette.unmount();
    cleanup();

    render(
      <AccessProvider
        config={{ mode: 'api', hybrid: false }}
        capabilities={['workspace.doc']}
        migrated={['workspace.doc']}
      >
        <RuntimeProvider runtime={driveRuntime([])}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <HomeModule />
            </TooltipProvider>
          </AchillesProvider>
        </RuntimeProvider>
      </AccessProvider>
    );
    await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), / });
    await userEvent.click(screen.getAllByRole('button', { name: /^New$/ })[0]);
    const items = await screen.findAllByRole('menuitem');
    const labels = items.map((item) => item.textContent?.trim());
    expect(labels).not.toContain('New Document');
    expect(labels).not.toContain('New Spreadsheet');
    expect(labels).not.toContain('New Base');
  });

  it('without workspace.base the palette drops New Base and every closed kind, and the Base dialog does not open', async () => {
    mountDrive(driveRuntime([]), {
      access: {
        capabilities: ['search', 'workspace', 'workspace.doc'],
        migrated: ['search', 'workspace', 'workspace.doc'],
      },
      extra: <OpenBaseModal />,
    });
    await userEvent.keyboard('{Meta>}k{/Meta}');
    expect(await screen.findByPlaceholderText(/Search Agents, Docs/)).toBeTruthy();
    expect(screen.queryAllByText('New Document')).toHaveLength(0);
    expect(screen.queryAllByText('New Base')).toHaveLength(0);
    expect(screen.queryAllByText('Create Base')).toHaveLength(0);
  });

  it('a file of a hidden kind keeps its header and shows when it cannot be opened here, Base included', async () => {
    mountDrive(driveRuntime([]), { access: WORKSPACE_ONLY });
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findAllByRole('heading', { level: 1, name: 'Q4 Product Launch Plan' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^(Un)?star file$/ })).toBeTruthy();
    expect(screen.getByText(CANT_OPEN)).toBeTruthy();
    expect(screen.getByText('Alex Morgan')).toBeTruthy();
    expect(screen.getByText(/Engineering · Last changed/)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Recent' }));
    await userEvent.click(await screen.findByText('Product Roadmap'));
    expect(await screen.findAllByRole('heading', { level: 1, name: 'Product Roadmap' })).toBeTruthy();
    expect(screen.getByText(CANT_OPEN)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^(Un)?star file$/ })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: /^(Un)?star Base$/ })).toHaveLength(0);
  });

  it('the header and the card name the owner and the place the server sends, for someone else\'s file too', async () => {
    const outsider: DemoRewrite = (req, body) =>
      req.method === 'GET' && req.path === `/v1/workspace/assets/${LAUNCH_PLAN_ID}`
        ? {
            ...(body as AssetResponse),
            space: null,
            owner: { ...(body as AssetResponse).owner, id: 'someone-else', displayName: 'Dana Outside' },
          }
        : body;
    mountDrive(driveRuntime([], outsider), { access: WORKSPACE_ONLY });
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText('Dana Outside')).toBeTruthy();
    expect(screen.getByText(/^Shared with Me · Last changed/)).toBeTruthy();
    expect(screen.getByText(/^Shared with Me · Updated/)).toBeTruthy();
  });

  it('the header places an own file without a Space in My Drive', async () => {
    const own: DemoRewrite = (req, body) =>
      req.method === 'GET' && req.path === `/v1/workspace/assets/${LAUNCH_PLAN_ID}`
        ? { ...(body as AssetResponse), space: null }
        : body;
    mountDrive(driveRuntime([], own));
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText(/^My Drive · Updated/)).toBeTruthy();
  });

  it('the header places a file made in this session in My Drive', async () => {
    mountDrive(driveRuntime([]));
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.keyboard('{Meta>}k{/Meta}');
    await userEvent.click(await screen.findByText('New Form'));
    expect(await screen.findByText(/^My Drive · Updated/)).toBeTruthy();
    expect(screen.getAllByText('Untitled Form').length).toBeGreaterThan(0);
  });

  it('a comment on a document can be posted, resolved and reopened', async () => {
    mountDrive(driveRuntime([]));
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    await userEvent.click(await screen.findByPlaceholderText('Add a comment...'));
    await userEvent.paste('Check the dates');
    await userEvent.click(screen.getByRole('button', { name: 'Post comment' }));
    expect(screen.getByText('Comments (1)')).toBeTruthy();
    expect(screen.getByText('Check the dates')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(screen.getByRole('button', { name: 'Resolve' })).toBeTruthy();
  });

  it('a document on a hybrid server door shows the card with no prototype note, and the demo door keeps its prototype with none', async () => {
    const hybrid = mountDrive(driveRuntime([]), {
      access: { ...WORKSPACE_ONLY, hybrid: true },
    });
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText(CANT_OPEN)).toBeTruthy();
    expect(screen.queryAllByRole('note')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'AI Writing Assist' }) === null).toBe(true);
    hybrid.unmount();

    mountDrive(driveRuntime([]));
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(screen.queryAllByRole('note')).toHaveLength(0);
  });

  it('the side panel of an open Base shows only when Base is accessible, otherwise the Workspace menu', async () => {
    const hidden = mountDrive(driveRuntime([]), { access: WORKSPACE_ONLY });
    await userEvent.click(await screen.findByText('Product Roadmap'));
    expect(await screen.findByText(CANT_OPEN)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Workspace' })).toBeTruthy();
    expect(screen.queryAllByText('Initiatives')).toHaveLength(0);
    hidden.unmount();

    mountDrive(driveRuntime([]));
    await userEvent.click(await screen.findByText('Product Roadmap'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Product Roadmap' })).toBeTruthy();
    expect(screen.getByText('Initiatives')).toBeTruthy();
  });

  it('no editor claims people online, a suggestion mode, or live data it does not refresh', async () => {
    const viewer: DemoRewrite = (req, body) =>
      req.method === 'GET' && req.path === `/v1/workspace/assets/${LAUNCH_PLAN_ID}`
        ? {
            ...(body as AssetResponse),
            access: {
              ...(body as AssetResponse).access,
              role: 'viewer',
              canRename: false,
              canMove: false,
              canShare: false,
            },
          }
        : body;
    const demo = mountDrive(driveRuntime([]), { extra: <AssetOpener /> });
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(screen.queryAllByText(/3 editors online/)).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: /Suggestion Mode/ })).toHaveLength(0);
    expect(screen.queryAllByText(/Tracked Suggestion/)).toHaveLength(0);
    // Nobody commented, so the rail says none.
    expect(screen.getByText('Comments (0)')).toBeTruthy();

    act(() => openAsset!(DECK_ID));
    expect(await screen.findByRole('button', { name: 'Presenter Mode' })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Refresh Live Data' })).toHaveLength(0);
    // The deck shows what its Base holds, and no amount or target that nothing holds.
    expect(screen.queryAllByText(/CSAT|Aligned on Q4 Goals|Planned Budget/)).toHaveLength(0);
    demo.unmount();

    mountDrive(driveRuntime([], viewer));
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText('Read-only preview')).toBeTruthy();
  });

  it('grid previews draw only what each file holds, and a file without content keeps its kind icon', async () => {
    await createBulkFiles(1);
    mountDrive(driveRuntime([]));
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));

    // The sheet shows its first real cells, not made-up amounts.
    expect(await screen.findByText('Social Media Campaigns')).toBeTruthy();
    expect(screen.getByText('Budget Category')).toBeTruthy();
    // A formula shows its result, as the editor does.
    expect(screen.queryAllByText(/^=/)).toHaveLength(0);
    expect(screen.getByText('1300')).toBeTruthy();
    // The document shows its own description.
    expect(
      screen.getByText(
        'Launch checklist, rollout timeline, and embedded Product Roadmap table for Q4.'
      )
    ).toBeTruthy();
    // Nothing invented remains: no fake totals, percentages, or stock sentences.
    expect(screen.queryAllByText('$4,500')).toHaveLength(0);
    expect(screen.queryAllByText('$19,000')).toHaveLength(0);
    expect(screen.queryAllByText('94%')).toHaveLength(0);
    expect(
      screen.queryAllByText('Collaborative team document with live editing and comments.')
    ).toHaveLength(0);
    // The bulk file was made on the server with no content: its card is still there.
    expect(screen.getByText('Bulk 1')).toBeTruthy();
  });
});
