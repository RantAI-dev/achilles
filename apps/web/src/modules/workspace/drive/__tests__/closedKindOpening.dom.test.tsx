// A document, spreadsheet or presentation that already exists: on a server door it opens the
// neutral card under its usual header, whatever the browser choices and capabilities say; on
// the demo door the prototype screens open the samples as before. Base and Form open as before.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { resetShareLinkSession } from '../../shareLinkOpened';
import {
  JORDAN_ID,
  PersonaSwitcher,
  driveRuntime,
  mountDrive,
  resetDemo,
  type DemoRewrite,
} from './demoDriveHarness';
import { createLinkedDoc } from './shareLinkOpenHarness';

const DOC_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const SHEET_ID = '461c34b1-cc61-5594-941f-bcff5bc1d770';
const SLIDE_ID = '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af';
const BASE_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
const CANT_OPEN = "This file can't be opened here yet.";
const CHOICE_KEYS = ['achilles.docEditor', 'achilles.sheetEditor', 'achilles.slideEditor'];

/** Every capability and migration the doors know, so nothing is hidden for want of a door. */
const ALL = [
  'workspace',
  'workspace.doc',
  'workspace.sheet',
  'workspace.slide',
  'workspace.form',
  'workspace.base',
  'docs.versions',
  'docs.comments',
  'docs.export',
  'office.import',
  'sheets.export',
  'drive.versions',
];

const CLOSED = [
  { id: DOC_ID, kind: 'doc', title: 'Q4 Product Launch Plan', prototype: 'AI Writing Assist' },
  { id: SHEET_ID, kind: 'sheet', title: 'Q4 Marketing Budget', prototype: 'Social Media Campaigns' },
  { id: SLIDE_ID, kind: 'slide', title: 'Q4 Team Kickoff Deck', prototype: 'Presenter Mode' },
] as const;

let openAsset: ((id: string) => void) | null = null;
function AssetOpener() {
  openAsset = useAchilles().setActiveAssetId;
  return null;
}

afterEach(() => {
  cleanup();
  resetDemo();
  resetShareLinkSession();
  for (const key of CHOICE_KEYS) localStorage.removeItem(key);
});

function setAllChoices() {
  for (const key of CHOICE_KEYS) localStorage.setItem(key, 'on');
}

async function expectCard(title: string, prototypeMarker: string, checkStar = true) {
  expect(await screen.findByText(CANT_OPEN)).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1, name: title }).length).toBeGreaterThan(0);
  if (checkStar) {
    expect(screen.getByRole('button', { name: /^(Un)?star file$/ }) !== null).toBe(true);
  }
  expect(screen.queryByText(prototypeMarker) === null).toBe(true);
  expect(screen.queryByText('This type of file cannot be opened here yet.') === null).toBe(true);
  expect(
    screen.queryByText('This file is not available. It may have been moved, or your access changed.') ===
      null
  ).toBe(true);
  expect(screen.queryAllByRole('note')).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Version history' }) === null).toBe(true);
}

describe('a closed kind on a server door', () => {
  for (const hybrid of [false, true]) {
    for (const kind of CLOSED) {
      it(`shows the card for a ${kind.kind} as its owner (hybrid ${hybrid})`, async () => {
        setAllChoices();
        mountDrive(driveRuntime([]), {
          access: { capabilities: ALL, migrated: ALL, hybrid },
          extra: <AssetOpener />,
        });
        await screen.findByText('Q4 Product Launch Plan');
        act(() => openAsset!(kind.id));
        await expectCard(kind.title, kind.prototype);
      });
    }
  }

  for (const kind of CLOSED) {
    it(`shows the card and the read-only header for a viewer of a ${kind.kind}`, async () => {
      const viewer: DemoRewrite = (req, body) =>
        req.method === 'GET' && req.path === `/v1/workspace/assets/${kind.id}`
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
      setAllChoices();
      mountDrive(driveRuntime([], viewer), {
        access: { capabilities: ALL, migrated: ALL, hybrid: true },
        extra: <AssetOpener />,
      });
      await screen.findByText('Q4 Product Launch Plan');
      act(() => openAsset!(kind.id));
      await expectCard(kind.title, kind.prototype);
      expect(screen.getByText('Read-only', { exact: true }) !== null).toBe(true);
    });

    it(`shows the card for a reader who only has the link to a ${kind.kind}`, async () => {
      setAllChoices();
      const linked = await createLinkedDoc('editor', 'members', {
        kind: kind.kind,
        title: `Linked ${kind.title}`,
      });
      window.history.replaceState(null, '', `/share/${linked.token}`);
      const dataSource = {
        id: `seed-demo-${JORDAN_ID}`,
        mode: 'demo' as const,
        loadInitialSnapshot: () => ({
          ...seedWorkspaceDataSource.loadInitialSnapshot(),
          defaultUserId: JORDAN_ID,
        }),
      };
      render(
        <AccessProvider config={{ mode: 'api', hybrid: true }} capabilities={ALL} migrated={ALL}>
          <RuntimeProvider runtime={driveRuntime([])}>
            <AchillesProvider dataSource={dataSource}>
              <TooltipProvider>
                <PersonaSwitcher />
                <AchillesShell />
              </TooltipProvider>
            </AchillesProvider>
          </RuntimeProvider>
        </AccessProvider>
      );
      await expectCard(`Linked ${kind.title}`, kind.prototype, false);
      expect(screen.queryByText('Read-only', { exact: true }) === null).toBe(true);
    });
  }

  it('opens a Form as before beside the closed kinds', async () => {
    setAllChoices();
    mountDrive(driveRuntime([]), {
      access: { capabilities: ALL, migrated: ALL, hybrid: true },
      extra: <AssetOpener />,
    });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Untitled Form' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Form Builder & Branching' })).toBeTruthy();
    expect(screen.queryByText(CANT_OPEN) === null).toBe(true);
  });

  it('opens a Base as before beside the closed kinds', async () => {
    setAllChoices();
    mountDrive(driveRuntime([]), {
      access: { capabilities: ALL, migrated: ALL, hybrid: true },
      extra: <AssetOpener />,
    });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => openAsset!(BASE_ID));
    expect(await screen.findByRole('heading', { level: 2, name: 'Product Roadmap' })).toBeTruthy();
    expect(screen.queryByText(CANT_OPEN) === null).toBe(true);
  });
});

describe('a closed kind on the demo door', () => {
  for (const kind of CLOSED) {
    it(`opens the prototype screen of a ${kind.kind} with its samples`, async () => {
      mountDrive(driveRuntime([]), { extra: <AssetOpener /> });
      await screen.findByText('Q4 Product Launch Plan');
      act(() => openAsset!(kind.id));
      if (kind.id === SLIDE_ID) {
        expect(await screen.findByRole('button', { name: 'Presenter Mode' })).toBeTruthy();
      } else {
        expect(await screen.findByText(kind.prototype)).toBeTruthy();
      }
      expect(screen.queryByText(CANT_OPEN) === null).toBe(true);
    });
  }

  it('opens a Form as before', async () => {
    mountDrive(driveRuntime([]), { extra: <AssetOpener /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Untitled Form' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Form Builder & Branching' })).toBeTruthy();
    expect(screen.queryByText(CANT_OPEN) === null).toBe(true);
  });

  it('opens a Base as before', async () => {
    mountDrive(driveRuntime([]), { extra: <AssetOpener /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => openAsset!(BASE_ID));
    expect(await screen.findByRole('heading', { level: 2, name: 'Product Roadmap' })).toBeTruthy();
    expect(screen.queryByText(CANT_OPEN) === null).toBe(true);
  });
});
