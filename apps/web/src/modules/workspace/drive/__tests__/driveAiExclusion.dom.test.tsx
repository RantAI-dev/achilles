// Per-file AI exclusion in the Drive: org owners and admins toggle it from a row or
// card menu (PATCH .../ai-exclusion), everyone sees the "AI excluded" pill on excluded
// files, members and guests get no menu item, and a refused toggle toasts without
// flipping the pill. The demo-door cases run the full shell; the scripted-door cases
// drive the list, grid and opened-file views at one org role each.
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ERROR_CODES } from '../../../../api/error-codes.gen';
import { ApiError } from '../../../../api/errors';
import type { AssetResponse } from '../../../../api/clients/workspace';
import type { OrgRole } from '../../../../types/achilles';
import { expectAbsent } from '../../../../test/expectAbsent';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { DriveFileGrid } from '../DriveFileGrid';
import { DriveFileList } from '../DriveFileList';
import { FileView } from '../FileView';
import type { MintFileDownload } from '../useAssetDownload';
import type { DriveAssetActions } from '../driveTypes';
import {
  CHRIS_ID,
  JORDAN_ID,
  PersonaSwitcher,
  driveRuntime,
  mountDrive,
  resetDemo,
  setSelectedSpace,
  switchToUser,
  waitForRequest,
  ENGINEERING_SPACE_ID,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import { scriptedMount } from './scriptedMount';

// Full-shell mounts on this shared machine run slower than the 5s default.
setDefaultTimeout(20_000);

const COMPANY_SPACE_ID = '7a1e0000-0000-4000-8000-000000000001';

/** What the browser tells the page about what is near the viewport, one box at a time. */
class FakeObserver {
  static byElement = new Map<Element, (entries: { isIntersecting: boolean }[]) => void>();
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(el: Element) {
    FakeObserver.byElement.set(el, this.callback);
  }
  disconnect() {}
  unobserve() {}
}

beforeEach(() => {
  FakeObserver.byElement = new Map();
  globalThis.IntersectionObserver = FakeObserver as never;
});

afterEach(() => {
  cleanup();
  resetDemo();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
});

/** Posts to the demo door itself, as the acting fixture user, and hands back the JSON body. */
async function apiPost(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await demoRuntime!.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status >= 300) throw new Error(`${path} answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Creates one doc on the demo door, in My Drive unless a Space is named. */
async function createDoc(title: string, spaceId: string | null = null): Promise<string> {
  const created = await apiPost('/v1/workspace/assets', { kind: 'base', title, spaceId });
  return created.id as string;
}

/** The table row holding `title`. */
function rowFor(title: string): HTMLElement {
  return screen.getByText(title).closest('tr')!;
}

/** Opens the More actions menu of the row holding `title`. */
async function openRowMenu(title: string): Promise<void> {
  await userEvent.click(within(rowFor(title)).getByRole('button', { name: 'More actions' }));
}

/** The recorded ai-exclusion PATCHes, in send order. */
function aiPatches(recorded: RecordedRequest[]): RecordedRequest[] {
  return recorded.filter((r) => r.method === 'PATCH' && r.path.endsWith('/ai-exclusion'));
}

describe('the AI exclusion toggle on the demo door', () => {
  it('owner excludes and re-includes a file from its row menu; the pill follows', async () => {
    const id = await createDoc('AI sectional doc');
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await screen.findByRole('table');
    expect(await screen.findByText('AI sectional doc')).toBeTruthy();
    expectAbsent(within(rowFor('AI sectional doc')).queryByText('AI excluded'));

    await openRowMenu('AI sectional doc');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Exclude from AI' }));
    const on = await waitForRequest(recorded, (r) => r.path === `/v1/workspace/assets/${id}/ai-exclusion`);
    expect(on.method).toBe('PATCH');
    expect(on.body).toEqual({ aiExcluded: true });
    expect(await within(rowFor('AI sectional doc')).findByText('AI excluded')).toBeTruthy();

    await openRowMenu('AI sectional doc');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Include in AI' }));
    await waitFor(() => expectAbsent(within(rowFor('AI sectional doc')).queryByText('AI excluded')));
    expect(aiPatches(recorded)).toHaveLength(2);
    expect(aiPatches(recorded)[1].body).toEqual({ aiExcluded: false });
  });

  it('org admin toggling a Company Space file they can view works the same', async () => {
    const id = await createDoc('Company AI doc', COMPANY_SPACE_ID);
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByRole('heading', { level: 1, name: 'Recent' });

    act(() => switchToUser!(CHRIS_ID));
    act(() => setSelectedSpace!(COMPANY_SPACE_ID));
    expect(await screen.findByText('Company AI doc')).toBeTruthy();

    await openRowMenu('Company AI doc');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Exclude from AI' }));
    await waitForRequest(recorded, (r) => r.path === `/v1/workspace/assets/${id}/ai-exclusion`);
    expect(await within(rowFor('Company AI doc')).findByText('AI excluded')).toBeTruthy();
  });

  it('an org member who manages the Space still sees no AI toggle', async () => {
    await createDoc('Engineering AI doc', ENGINEERING_SPACE_ID);
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('heading', { level: 1, name: 'Recent' });

    act(() => switchToUser!(JORDAN_ID));
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    expect(await screen.findByText('Engineering AI doc')).toBeTruthy();

    await openRowMenu('Engineering AI doc');
    // The menu really opened: only the AI items are missing.
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expectAbsent(screen.queryByRole('menuitem', { name: 'Exclude from AI' }));
    expectAbsent(screen.queryByRole('menuitem', { name: 'Include in AI' }));
  });

  it('a 403 refusal toasts the server message and leaves the file included', async () => {
    const id = await createDoc('Refused AI doc');
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'PATCH' && req.path === `/v1/workspace/assets/${id}/ai-exclusion`) {
        throw new ApiError({
          status: 403,
          code: 'permission_denied',
          message: ERROR_CODES.permission_denied.message,
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await screen.findByRole('table');
    expect(await screen.findByText('Refused AI doc')).toBeTruthy();

    await openRowMenu('Refused AI doc');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Exclude from AI' }));
    expect(await screen.findByText(ERROR_CODES.permission_denied.message)).toBeTruthy();
    expectAbsent(within(rowFor('Refused AI doc')).queryByText('AI excluded'));

    await openRowMenu('Refused AI doc');
    expect(await screen.findByRole('menuitem', { name: 'Exclude from AI' })).toBeTruthy();
  });

  it('a 409 asset_trashed refusal toasts the server message and leaves the file included', async () => {
    const id = await createDoc('Conflicted AI doc');
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'PATCH' && req.path === `/v1/workspace/assets/${id}/ai-exclusion`) {
        throw new ApiError({
          status: 409,
          code: 'asset_trashed',
          message: ERROR_CODES.asset_trashed.message,
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await screen.findByRole('table');
    expect(await screen.findByText('Conflicted AI doc')).toBeTruthy();

    await openRowMenu('Conflicted AI doc');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Exclude from AI' }));
    expect(await screen.findByText(ERROR_CODES.asset_trashed.message)).toBeTruthy();
    expectAbsent(within(rowFor('Conflicted AI doc')).queryByText('AI excluded'));
  });

  it('a second toggle while the first is pending sends no second PATCH', async () => {
    const id = await createDoc('Pending AI doc');
    const recorded: RecordedRequest[] = [];
    const slow: DemoRewrite = async (req, body) => {
      if (req.method === 'PATCH' && req.path === `/v1/workspace/assets/${id}/ai-exclusion`) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return body;
    };
    mountDrive(driveRuntime(recorded, slow));
    await screen.findByRole('table');
    expect(await screen.findByText('Pending AI doc')).toBeTruthy();

    await openRowMenu('Pending AI doc');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Exclude from AI' }));
    await waitFor(() => expect(aiPatches(recorded)).toHaveLength(1));

    // Reopen while the PATCH is still in flight and try the item again: the pending
    // state disables it and the toggle handler refuses a concurrent second send.
    await openRowMenu('Pending AI doc');
    const item = await screen.findByRole('menuitem', { name: 'Exclude from AI' });
    fireEvent.click(item);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(aiPatches(recorded)).toHaveLength(1);
    expect(await within(rowFor('Pending AI doc')).findByText('AI excluded')).toBeTruthy();
  });
});

const access = { role: 'owner', canRename: true, canMove: true, canShare: true, canDuplicate: true } as const;

function docAsset(id: string, title: string, aiExcluded: boolean): AssetResponse {
  return {
    id,
    kind: 'doc',
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex Owner' },
    space: null,
    aiExcluded,
    spaceScope: 'my_drive',
    access: { ...access },
    fileSummary: null,
    currentVersion: null,
  };
}

/** Stub actions recording every AI toggle the menu asks for. */
function stubActions(toggled: { id: string; aiExcluded: boolean }[]): DriveAssetActions {
  return {
    open: () => {},
    toggleStar: () => {},
    share: () => {},
    linkToProject: () => {},
    moveToSpace: () => {},
    rename: () => {},
    duplicate: () => {},
    download: () => {},
    trash: () => {},
    toggleAiExclusion: (asset) => {
      toggled.push(asset);
    },
  };
}

function mountList(assets: AssetResponse[], orgRole: OrgRole, toggled: { id: string; aiExcluded: boolean }[]) {
  return scriptedMount(
    <TooltipProvider>
      <DriveFileList
        assets={assets}
        actions={stubActions(toggled)}
        showProjects={false}
        projectMap={new Map()}
        projectIdsFor={() => []}
        usersById={new Map()}
        currentUserId="user-1"
        sortable={false}
        sortKey="title"
        sortDir="asc"
        onSort={() => {}}
        orgRole={orgRole}
      />
    </TooltipProvider>,
    {}
  );
}

describe('the AI toggle and pill in the list and grid', () => {
  it('owner sees Exclude on an included file and the toggle carries the current flag', async () => {
    const toggled: { id: string; aiExcluded: boolean }[] = [];
    mountList([docAsset('asset-1', 'Plain doc', false)], 'owner', toggled);
    expect(await screen.findByText('Plain doc')).toBeTruthy();
    expectAbsent(within(rowFor('Plain doc')).queryByText('AI excluded'));

    await userEvent.click(within(rowFor('Plain doc')).getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Exclude from AI' }));
    expect(toggled).toEqual([{ id: 'asset-1', aiExcluded: false }]);
  });

  it('admin sees Include and the pill on an excluded file', async () => {
    const toggled: { id: string; aiExcluded: boolean }[] = [];
    mountList([docAsset('asset-1', 'Secret doc', true)], 'admin', toggled);
    expect(await screen.findByText('Secret doc')).toBeTruthy();
    const badge = within(rowFor('Secret doc')).getByText('AI excluded');
    expect(badge.tagName).toBe('SPAN');
    expectAbsent(badge.closest('[role="status"]'));

    await userEvent.click(within(rowFor('Secret doc')).getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Include in AI' }));
    expect(toggled).toEqual([{ id: 'asset-1', aiExcluded: true }]);
  });

  it('member and guest see no AI menu item in the list', async () => {
    for (const orgRole of ['member', 'guest'] as const) {
      cleanup();
      const toggled: { id: string; aiExcluded: boolean }[] = [];
      mountList([docAsset('asset-1', 'Plain doc', false)], orgRole, toggled);
      expect(await screen.findByText('Plain doc')).toBeTruthy();
      await userEvent.click(within(rowFor('Plain doc')).getByRole('button', { name: 'More actions' }));
      expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
      expectAbsent(screen.queryByRole('menuitem', { name: 'Exclude from AI' }));
      expectAbsent(screen.queryByRole('menuitem', { name: 'Include in AI' }));
      expect(toggled).toHaveLength(0);
    }
  });

  it('the grid pills only the excluded card, and a member card menu has no AI item', async () => {
    const toggled: { id: string; aiExcluded: boolean }[] = [];
    scriptedMount(
      <TooltipProvider>
        <DriveFileGrid
          assets={[docAsset('asset-1', 'Secret card', true), docAsset('asset-2', 'Plain card', false)]}
          baseRecords={[]}
          actions={stubActions(toggled)}
          showProjects={false}
          projectMap={new Map()}
          projectIdsFor={() => []}
          usersById={new Map()}
          currentUserId="user-1"
          orgRole="member"
        />
      </TooltipProvider>,
      {}
    );
    expect(await screen.findByText('Secret card')).toBeTruthy();
    const secretCard = screen.getByText('Secret card').closest('div.group.rounded-lg');
    const plainCard = screen.getByText('Plain card').closest('div.group.rounded-lg');
    expect(within(secretCard as HTMLElement).getByText('AI excluded')).toBeTruthy();
    expectAbsent(within(plainCard as HTMLElement).queryByText('AI excluded'));

    await userEvent.click(within(secretCard as HTMLElement).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expectAbsent(screen.queryByRole('menuitem', { name: 'Exclude from AI' }));
    expectAbsent(screen.queryByRole('menuitem', { name: 'Include in AI' }));
    expect(toggled).toHaveLength(0);
  });
});

function openedFile(aiExcluded: boolean): AssetResponse {
  return {
    id: 'asset-1',
    kind: 'file',
    title: 'report.docx',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex' },
    space: null,
    aiExcluded,
    spaceScope: 'my_drive',
    access: { role: 'owner', canShare: true, canMove: true, canRename: true, canDuplicate: true },
    currentVersion: {
      id: 'version-1',
      versionNumber: 1,
      filename: 'report.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 2048,
      hasThumbnail: false,
    },
  };
}

describe('the pill in the opened file view', () => {
  const noMint: MintFileDownload = () => Promise.reject(new Error('no mint expected'));

  it('an excluded opened file carries the pill by its name', async () => {
    scriptedMount(
      <FileView asset={openedFile(true)} shareLinkId={null} linkEnd={null} onBack={() => {}} mint={noMint} />,
      {}
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'report.docx' })).toBeTruthy();
    expect(screen.getByText('AI excluded')).toBeTruthy();
  });

  it('an included opened file carries no pill', async () => {
    scriptedMount(
      <FileView asset={openedFile(false)} shareLinkId={null} linkEnd={null} onBack={() => {}} mint={noMint} />,
      {}
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'report.docx' })).toBeTruthy();
    expectAbsent(screen.queryByText('AI excluded'));
  });
});
