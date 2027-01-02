// Trash in the Drive on the demo door: the Trash view and its empty state, Restore and Delete
// forever (confirm, refusal), Empty Trash looping on hasMore, Move to Trash where the server
// allows it (owner and Space managers) with Undo, the asset_trashed message on a refused rename,
// the storage bar, and the storage-limit banner's link into Trash. The demo store outlives one
// test, so each starts from the fixtures.
import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ME, tick, type Route } from '../../../../auth/__tests__/fakeServer';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ERROR_CODES } from '../../../../api/error-codes.gen';
import { ApiError } from '../../../../api/errors';
import type { AssetResponse, SpaceResponse } from '../../../../api/clients/workspace';
import { DriveStorageBar } from '../DriveStorageBar';
import { TrashView } from '../TrashView';
import { TrashedAssetView } from '../TrashedAssetView';
import { EmptyTrashDialog, MAX_EMPTY_TRASH_CALLS, drainEmptyTrash } from '../EmptyTrashDialog';
import { PurgeAssetDialog } from '../PurgeAssetDialog';
import {
  CHRIS_ID,
  DAVID_ID,
  ELENA_ID,
  JORDAN_ID,
  PersonaSwitcher,
  TAYLOR_ID,
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  resetDemo,
  setProjectScope,
  setSelectedSpace,
  switchToUser,
  waitForRequest,
  ENGINEERING_SPACE_ID,
  Q4_LAUNCH_PROJECT_ID,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import { scriptedMount } from './scriptedMount';
import { createLinkedDoc, grantJordan, mountShareLink } from './shareLinkOpenHarness';

// Full-shell mounts on this shared machine run slower than the 5s default.
setDefaultTimeout(20_000);

const MB = 1024 * 1024;
const NO_LIMIT = 9_007_199_254_740_991;
const COMPANY_SPACE_ID = '7a1e0000-0000-4000-8000-000000000001';

afterEach(() => {
  cleanup();
  resetDemo();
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

/** Creates one doc in My Drive on the demo door. */
async function createBase(title: string): Promise<string> {
  const created = await apiPost('/v1/workspace/assets', { kind: 'base', title, spaceId: null });
  return created.id as string;
}

/**
 * Creates one doc and trashes it. Callers that need a Trash order trash in sequence with a
 * pause between, so each trashedAt is its own millisecond (the list is newest first).
 */
async function createTrashedBase(title: string): Promise<string> {
  const id = await createBase(title);
  await apiPost(`/v1/workspace/assets/${id}/trash`);
  return id;
}

/** Opens the Trash section from the Drive navigation. */
async function openTrash(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Trash' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Trash' })).toBeTruthy();
}

/** The table row holding `title`. */
function rowFor(title: string): HTMLElement {
  return screen.getByText(title).closest('tr')!;
}

/** A promise the test resolves when it wants the scripted answer to land. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Padded band divs holding no text: the empty error band a dialog must not show while idle. */
function emptyPaddedBands(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll('div')).filter(
    (d) => d.className.includes('px-4 py-3.5') && (d.textContent ?? '').trim() === ''
  );
}

/** Opens the More actions menu of the row holding `title`. */
async function openRowMenu(title: string): Promise<void> {
  await userEvent.click(within(rowFor(title)).getByRole('button', { name: 'More actions' }));
}

/** Opens the phone menu of a Trash row, whose trigger names its file. */
async function openTrashRowMenu(title: string): Promise<void> {
  await userEvent.click(within(rowFor(title)).getByRole('button', { name: `More actions for ${title}` }));
}

describe('the Trash view', () => {
  it('shows its empty state, with Empty Trash disabled', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await screen.findByRole('table');
    await openTrash();
    expect(await screen.findByText('Trash is empty')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Empty Trash' }) as HTMLButtonElement).disabled).toBe(true);
    await waitForRequest(recorded, (r) => r.path.includes('view=trash'));
  });

  it('a filter matching nothing says so, keeps Empty Trash enabled, and Clear filters restores the row', async () => {
    await createTrashedBase('Filterable file');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Filterable file');

    fireEvent.change(screen.getByPlaceholderText('Search files...'), {
      target: { value: 'no such file' },
    });
    expect(await screen.findByText('No files in Trash match')).toBeTruthy();
    expect(screen.queryAllByText('Trash is empty')).toHaveLength(0);
    expect((screen.getByRole('button', { name: 'Empty Trash' }) as HTMLButtonElement).disabled).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('Filterable file')).toBeTruthy();
  });

  it('a project scope does not hide Trash files or disable Empty Trash', async () => {
    await createTrashedBase('Scoped trash file');
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => setProjectScope!(Q4_LAUNCH_PROJECT_ID));
    await openTrash();
    expect(await screen.findByText('Scoped trash file')).toBeTruthy();
    expect(screen.queryAllByText('Trash is empty')).toHaveLength(0);
    expect((screen.getByRole('button', { name: 'Empty Trash' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('the Trash header has no New menu, Read-only chip, layout toggle, sort control, or upload', async () => {
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');

    // The controls really are there in My Drive, so their absence in Trash is the gate.
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    expect(await screen.findByRole('button', { name: /^New$/ })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Layout view' })).toBeTruthy();
    expect(screen.getByLabelText('Sort by')).toBeTruthy();
    expect(document.querySelectorAll('input[type="file"]').length).toBeGreaterThan(0);

    await openTrash();
    expect(screen.queryAllByRole('button', { name: /^New$/ })).toHaveLength(0);
    expect(screen.queryAllByText('Read-only', { exact: true })).toHaveLength(0);
    expect(screen.queryAllByRole('group', { name: 'Layout view' })).toHaveLength(0);
    expect(screen.queryAllByLabelText('Sort by')).toHaveLength(0);
    expect(document.querySelectorAll('input[type="file"]')).toHaveLength(0);
  });

  it('lists newest trashed first, with where it was and when it goes forever', async () => {
    await createTrashedBase('First trashed');
    await tick(10);
    await createTrashedBase('Second trashed');
    await tick(10);
    await createTrashedBase('Third trashed');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();

    const rows = await waitFor(async () => {
      const table = await screen.findByRole('table');
      const found = within(table).getAllByRole('row').slice(1);
      expect(found).toHaveLength(3);
      return found;
    });
    expect(rows[0].textContent).toContain('Third trashed');
    expect(rows[1].textContent).toContain('Second trashed');
    expect(rows[2].textContent).toContain('First trashed');
    expect(rows[0].textContent).toContain('My Drive');
    expect(rows[0].textContent).toMatch(/\d{4}/);
    // The header carries the words; the cell under it shows just its date.
    expect(screen.getByRole('columnheader', { name: 'Deleted forever on' })).toBeTruthy();
    const purgeCell = within(rows[0]).getAllByRole('cell')[2];
    expect(purgeCell.textContent).toMatch(/\d{4}/);
    expect(purgeCell.textContent).not.toContain('Deleted forever on');
  });

  it('restores a row, and the file is back in My Drive', async () => {
    await createTrashedBase('Restore me');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Restore me');
    await userEvent.click(within(rowFor('Restore me')).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(screen.queryAllByText('Restore me')).toHaveLength(0));

    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    expect(await screen.findByText('Restore me')).toBeTruthy();
  });

  it('the phone actions menu restores a row, so the name keeps its width below sm', async () => {
    await createTrashedBase('Menu restore me');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Menu restore me');
    await openTrashRowMenu('Menu restore me');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }));
    await waitFor(() => expect(screen.queryAllByText('Menu restore me')).toHaveLength(0));
  });

  it('a refused row Restore toasts the server message', async () => {
    await createTrashedBase('Refused restore');
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path.endsWith('/restore')) {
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
    await openTrash();
    await screen.findByText('Refused restore');
    await userEvent.click(within(rowFor('Refused restore')).getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText(ERROR_CODES.permission_denied.message)).toBeTruthy();
  });

  it('a refused restore in the trashed view shows the server message there', async () => {
    // Scripted door, so the refusal lands without the demo store restoring behind it.
    const routes: Record<string, Route> = {
      'POST /v1/workspace/assets/asset-1/restore': () =>
        Response.json(
          {
            error: {
              code: 'permission_denied',
              message: ERROR_CODES.permission_denied.message,
              requestId: 'req-1',
            },
          },
          { status: 403 }
        ),
    };
    const asset = {
      id: 'asset-1',
      kind: 'base',
      title: 'Held restore',
      owner: { id: ME.id, displayName: 'Alex Morgan' },
      space: null,
      aiExcluded: false,
      spaceScope: 'my_drive',
      isStarred: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      trashedAt: '2026-01-02T00:00:00.000Z',
      purgeAt: '2026-02-01T00:00:00.000Z',
      access: { role: 'owner', canRename: false, canMove: false, canShare: false, canDuplicate: false },
      fileSummary: null,
      currentVersion: null,
    } as unknown as AssetResponse;
    scriptedMount(
      <TrashedAssetView asset={asset} currentUserId={ME.id} spacesById={new Map()} onBack={() => {}} />,
      routes
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(ERROR_CODES.permission_denied.message);
  });

  it('opening a trashed row shows its trashed state, not the editor', async () => {
    await createTrashedBase('Open trashed');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();
    await userEvent.click(await screen.findByText('Open trashed'));

    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.getByText(/Deleted forever on/)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(screen.queryAllByText(/is in Trash\./)).toHaveLength(0));
  });

  it('Back to Trash returns to the Trash list', async () => {
    await createTrashedBase('Back target');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();
    await userEvent.click(await screen.findByText('Back target'));
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to Trash' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Trash' })).toBeTruthy();
    expect(await screen.findByText('Back target')).toBeTruthy();
  });

  it('a link viewer of a trashed file sees Back to Drive and lands where they were, not in Trash', async () => {
    const { assetId, token } = await createLinkedDoc('editor');
    await grantJordan(assetId, 'viewer');
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${assetId}`) return body;
      const one = body as AssetResponse;
      return {
        ...one,
        trashedAt: '2026-11-11T08:30:00.000Z',
        access: { ...one.access, role: 'viewer', canShare: true, canMove: true },
      };
    };
    mountShareLink(JORDAN_ID, token, [], rewrite);
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Back to Trash' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);

    // Jordan's own Trash holds nothing of Alex's: back goes to the section the link landed in.
    await userEvent.click(screen.getByRole('button', { name: 'Back to Drive' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Recent' })).toBeTruthy();
    expect(screen.queryAllByText(/is in Trash\./)).toHaveLength(0);
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Trash' })).toHaveLength(0);
  });

  it("a Space manager sees no actions while the Spaces answer is held back, then Back to Trash and Restore", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rewrite: DemoRewrite = async (req, body) => {
      if (req.method === 'GET' && req.path.startsWith('/v1/workspace/spaces')) await gate;
      return body;
    };
    const created = await apiPost('/v1/workspace/assets', {
      kind: 'base',
      title: 'Manager pending file',
      spaceId: ENGINEERING_SPACE_ID,
    });
    const id = created.id as string;
    await apiPost(`/v1/workspace/assets/${id}/trash`);
    mountDrive(driveRuntime([], rewrite), { extra: <PersonaSwitcher /> });
    await screen.findByRole('heading', { level: 1, name: 'Recent' });

    // Jordan manages Engineering, but until the Spaces list answers the view cannot know it:
    // no back button, no Restore, and not the only-owner line either.
    act(() => switchToUser!(JORDAN_ID));
    act(() => openWorkspaceAsset!(id));
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Back to Drive' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Back to Trash' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(screen.queryAllByText('Only the owner or a Space manager can restore this file.')).toHaveLength(0);

    release();
    expect(await screen.findByRole('button', { name: 'Back to Trash' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Back to Drive' })).toHaveLength(0);
  });

  it('a Space editor who is not a manager sees no Restore on a trashed Space file; the manager does', async () => {
    const created = await apiPost('/v1/workspace/assets', {
      kind: 'base',
      title: 'Editor trashed file',
      spaceId: ENGINEERING_SPACE_ID,
    });
    const id = created.id as string;
    await apiPost(`/v1/workspace/assets/${id}/trash`);
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');

    // David edits in Engineering but does not manage it: he can read the trashed doc, and the
    // server would refuse his restore, so no Restore is offered — only who may restore it.
    act(() => switchToUser!(DAVID_ID));
    act(() => openWorkspaceAsset!(id));
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(
      screen.getByText('Only the owner or a Space manager can restore this file.')
    ).toBeTruthy();

    // Jordan manages Engineering, so Jordan gets the Restore the rule allows.
    act(() => switchToUser!(JORDAN_ID));
    expect(await screen.findByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(
      screen.queryAllByText('Only the owner or a Space manager can restore this file.')
    ).toHaveLength(0);
  });

  it('a Space manager who does not own the file sees Restore and Delete forever in Trash; a non-manager sees neither', async () => {
    const created = await apiPost('/v1/workspace/assets', {
      kind: 'base',
      title: 'Manager trashed file',
      spaceId: ENGINEERING_SPACE_ID,
    });
    await apiPost(`/v1/workspace/assets/${created.id as string}/trash`);
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');

    // David edits in Engineering but does not manage it and does not own the doc: his Trash
    // offers neither action.
    act(() => switchToUser!(DAVID_ID));
    await openTrash();
    expect(await screen.findByText('Trash is empty')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: 'Delete forever' })).toHaveLength(0);

    // Jordan manages Engineering without owning the doc, so Jordan's Trash row for it
    // carries both actions.
    act(() => switchToUser!(JORDAN_ID));
    expect(await screen.findByText('Manager trashed file')).toBeTruthy();
    const row = rowFor('Manager trashed file');
    expect(await within(row).findByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Delete forever' })).toBeTruthy();
  });

  it('TrashView hides both actions on a row the caller may not restore, and shows both to a Space manager', async () => {
    // The server's Trash list only returns rows the caller may restore, so a row shown to a
    // non-manager can only be driven at this component: David's view of Alex's trashed
    // Engineering doc, with and without Engineering's manager flag.
    const asset = {
      id: 'asset-1',
      kind: 'base',
      title: 'Alex trashed file',
      owner: { id: ME.id, displayName: 'Alex Morgan' },
      space: { id: ENGINEERING_SPACE_ID, name: 'Engineering' },
      aiExcluded: false,
      spaceScope: 'visible_space',
      isStarred: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      trashedAt: '2026-01-02T00:00:00.000Z',
      purgeAt: '2026-02-01T00:00:00.000Z',
      access: { role: 'editor', canRename: false, canMove: false, canShare: false, canDuplicate: false },
      fileSummary: null,
      currentVersion: null,
    } as unknown as AssetResponse;
    const mountTrashView = (canManage: boolean) => {
      const spaces = new Map<string, SpaceResponse>([
        [ENGINEERING_SPACE_ID, { id: ENGINEERING_SPACE_ID, access: { canManage } } as unknown as SpaceResponse],
      ]);
      return scriptedMount(
        <TrashView
          assets={[asset]}
          currentUserId={DAVID_ID}
          spacesById={spaces}
          onOpen={() => {}}
          hasMore={false}
          isFetchingNextPage={false}
          onShowMore={() => {}}
        />,
        {},
        { store: true }
      );
    };

    mountTrashView(false);
    const heldRow = rowFor('Alex trashed file');
    expect(within(heldRow).queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(within(heldRow).queryAllByRole('button', { name: 'Delete forever' })).toHaveLength(0);
    cleanup();

    mountTrashView(true);
    const managerRow = rowFor('Alex trashed file');
    expect(within(managerRow).getByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(within(managerRow).getByRole('button', { name: 'Delete forever' })).toBeTruthy();
  });

  it('Delete forever confirms by name, then the row is gone', async () => {
    await createTrashedBase('Delete me forever');
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Delete me forever');
    await userEvent.click(within(rowFor('Delete me forever')).getByRole('button', { name: 'Delete forever' }));

    const dialog = await screen.findByRole('dialog', { name: 'Delete forever?' });
    expect(dialog.textContent).toContain('Delete me forever');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete forever' }));
    await waitFor(() => expect(screen.queryAllByText('Delete me forever')).toHaveLength(0));
    await waitForRequest(recorded, (r) => r.method === 'DELETE');
    expect(await screen.findByText('Trash is empty')).toBeTruthy();
  });

  it('a refused Delete forever shows the server message in the dialog', async () => {
    await createTrashedBase('Held file');
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'DELETE' && req.path.startsWith('/v1/workspace/assets/')) {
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
    await openTrash();
    await screen.findByText('Held file', {}, { timeout: 10000 });
    await userEvent.click(within(rowFor('Held file')).getByRole('button', { name: 'Delete forever' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete forever?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete forever' }));
    expect(await within(dialog).findByText(ERROR_CODES.permission_denied.message)).toBeTruthy();
    // The rewrite refuses after the demo door ran, so its row is gone behind the dialog; what
    // the refusal proves here is the message and that Cancel closes without deleting.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog', { name: 'Delete forever?' })).toHaveLength(0));
  });

  it('Empty Trash repeats while hasMore, then toasts the totals', async () => {
    await createTrashedBase('Empty one');
    await createTrashedBase('Empty two');
    let calls = 0;
    const scripted: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/trash/empty') {
        calls += 1;
        return calls === 1
          ? { purgedCount: 2, skippedHeldCount: 1, skippedRefusedCount: 0, failedCount: 1, hasMore: true, nextCursor: null }
          : { purgedCount: 1, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: false, nextCursor: null };
      }
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, scripted));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Empty one');
    await userEvent.click(screen.getByRole('button', { name: 'Empty Trash' }));
    const dialog = await screen.findByRole('dialog', { name: 'Empty Trash?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Empty Trash' }));

    expect(await screen.findByText(/Deleted 3 files forever\./)).toBeTruthy();
    expect(screen.getByText(/1 kept because of a legal hold\./)).toBeTruthy();
    expect(screen.getByText(/1 could not be deleted\./)).toBeTruthy();
    expect(calls).toBe(2);
    expect(recorded.filter((r) => r.path === '/v1/workspace/trash/empty')).toHaveLength(2);
  });

  it('stops after one call when a call purges nothing but hasMore stays true', async () => {
    await createTrashedBase('Stuck file');
    let calls = 0;
    const scripted: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/trash/empty') {
        calls += 1;
        return { purgedCount: 0, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 5, hasMore: true, nextCursor: null };
      }
      return body;
    };
    mountDrive(driveRuntime([], scripted));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Stuck file');
    await userEvent.click(screen.getByRole('button', { name: 'Empty Trash' }));
    const dialog = await screen.findByRole('dialog', { name: 'Empty Trash?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Empty Trash' }));

    expect(await screen.findByText(/5 could not be deleted\./)).toBeTruthy();
    expect(screen.getByText(/Deleted 0 files forever\./)).toBeTruthy();
    expect(screen.getByText(/Some files are still in Trash\./)).toBeTruthy();
    expect(calls).toBe(1);
  });

  it('a later Empty Trash call that throws toasts the purged totals with the error', async () => {
    await createTrashedBase('Empty throw one');
    let calls = 0;
    const scripted: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/trash/empty') {
        calls += 1;
        if (calls === 1) {
          return { purgedCount: 2, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: true, nextCursor: null };
        }
        throw new ApiError({
          status: 403,
          code: 'permission_denied',
          message: ERROR_CODES.permission_denied.message,
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], scripted));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('Empty throw one');
    await userEvent.click(screen.getByRole('button', { name: 'Empty Trash' }));
    const dialog = await screen.findByRole('dialog', { name: 'Empty Trash?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Empty Trash' }));

    expect(await screen.findByText(/Deleted 2 files forever\./)).toBeTruthy();
    expect(screen.getByText(new RegExp(ERROR_CODES.permission_denied.message))).toBeTruthy();
    expect(screen.getByText(/Some files are still in Trash\./)).toBeTruthy();
    expect(calls).toBe(2);
  });

  it('draining passes nextCursor on, so a page of failed rows does not stop it', async () => {
    const cursors: (string | null)[] = [];
    const totals = await drainEmptyTrash(async (cursor) => {
      cursors.push(cursor);
      return cursor === null
        ? { purgedCount: 0, skippedHeldCount: 0, skippedRefusedCount: 1, failedCount: 4, hasMore: true, nextCursor: 'after-5' }
        : { purgedCount: 3, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: false, nextCursor: null };
    });
    expect(cursors).toEqual([null, 'after-5']);
    expect(totals).toEqual({ purged: 3, skippedHeld: 0, failed: 5, more: false, error: null });
  });

  it('draining stops at the call cap however long hasMore stays true', async () => {
    let calls = 0;
    const totals = await drainEmptyTrash(async () => {
      calls += 1;
      return { purgedCount: 1, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: true, nextCursor: null };
    });
    expect(calls).toBe(MAX_EMPTY_TRASH_CALLS);
    expect(totals).toEqual({ purged: MAX_EMPTY_TRASH_CALLS, skippedHeld: 0, failed: 0, more: true, error: null });
  });

  it('draining stops when a call purges nothing and returns the cursor it was sent', async () => {
    const cursors: (string | null)[] = [];
    const totals = await drainEmptyTrash(async (cursor) => {
      cursors.push(cursor);
      return cursor === null
        ? { purgedCount: 2, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: true, nextCursor: 'after-2' }
        : { purgedCount: 0, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 3, hasMore: true, nextCursor: 'after-2' };
    });
    expect(cursors).toEqual([null, 'after-2']);
    expect(totals).toEqual({ purged: 2, skippedHeld: 0, failed: 3, more: true, error: null });
  });
});

describe('the purge dialogs', () => {
  it('the Delete forever confirm wraps the file name instead of truncating it, with no empty band', async () => {
    await createTrashedBase('A very long file name that must stay readable in the confirm dialog');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await openTrash();
    await screen.findByText('A very long file name that must stay readable in the confirm dialog');
    await userEvent.click(
      within(rowFor('A very long file name that must stay readable in the confirm dialog')).getByRole('button', {
        name: 'Delete forever',
      })
    );
    const dialog = await screen.findByRole('dialog', { name: 'Delete forever?' });
    const description = within(dialog).getByText(/will be permanently deleted\./);
    expect(description.textContent).toContain('A very long file name that must stay readable');
    expect(description.className).not.toContain('truncate');
    expect(emptyPaddedBands(dialog)).toHaveLength(0);
  });

  it('Empty Trash shows progress while pending, and no empty band while idle', async () => {
    const gate = deferred<Response>();
    scriptedMount(<EmptyTrashDialog open onClose={() => {}} />, {
      'POST /v1/workspace/trash/empty': () => gate.promise,
    });
    const dialog = await screen.findByRole('dialog', { name: 'Empty Trash?' });
    expect(emptyPaddedBands(dialog)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Empty Trash' }));
    expect(await within(dialog).findByText('Emptying Trash…')).toBeTruthy();
    gate.resolve(
      Response.json({ purgedCount: 1, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: false, nextCursor: null })
    );
    await tick(20);
  });

  it('a first Empty Trash call that throws keeps the dialog open with the server message', async () => {
    scriptedMount(<EmptyTrashDialog open onClose={() => {}} />, {
      'POST /v1/workspace/trash/empty': () =>
        Response.json(
          {
            error: {
              code: 'permission_denied',
              message: ERROR_CODES.permission_denied.message,
              requestId: 'req-1',
            },
          },
          { status: 403 }
        ),
    });
    const dialog = await screen.findByRole('dialog', { name: 'Empty Trash?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Empty Trash' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain(ERROR_CODES.permission_denied.message);
    expect(screen.getByRole('dialog', { name: 'Empty Trash?' })).toBeTruthy();
  });

  it('Delete forever shows progress while pending', async () => {
    const gate = deferred<Response>();
    let closed = false;
    const asset = {
      id: 'asset-1',
      kind: 'base',
      title: 'Pending purge',
      owner: { id: ME.id, displayName: 'Alex Morgan' },
      space: null,
      aiExcluded: false,
      spaceScope: 'my_drive',
      isStarred: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      trashedAt: '2026-01-02T00:00:00.000Z',
      purgeAt: '2026-02-01T00:00:00.000Z',
      access: { role: 'owner', canRename: false, canMove: false, canShare: false, canDuplicate: false },
      fileSummary: null,
      currentVersion: null,
    } as unknown as AssetResponse;
    scriptedMount(
      <PurgeAssetDialog
        asset={asset}
        onClose={() => {
          closed = true;
        }}
      />,
      { 'DELETE /v1/workspace/assets/asset-1': () => gate.promise }
    );
    const dialog = await screen.findByRole('dialog', { name: 'Delete forever?' });
    expect(emptyPaddedBands(dialog)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete forever' }));
    expect(await within(dialog).findByText('Deleting…')).toBeTruthy();
    gate.resolve(new Response(null, { status: 204 }));
    await tick(20);
    expect(closed).toBe(true);
  });
});

describe('Move to Trash', () => {
  it('trashes from the list menu, and Undo restores it', async () => {
    await createBase('Trash from menu');
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByText('Trash from menu');
    await openRowMenu('Trash from menu');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to Trash' }));
    await waitFor(() => expect(screen.queryAllByText('Trash from menu')).toHaveLength(0));
    await waitForRequest(recorded, (r) => r.method === 'POST' && r.path.endsWith('/trash'));

    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Trash from menu')).toBeTruthy();
    expect(await screen.findByText('Restored “Trash from menu”.')).toBeTruthy();
  });

  it('trashes from the grid menu', async () => {
    await createBase('Grid trash me');
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByText('Grid trash me');
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    const heading = await screen.findByRole('heading', { name: 'Grid trash me' });
    const card = heading.closest('div.group')!;
    await userEvent.click(within(card).getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to Trash' }));
    await waitFor(() => expect(screen.queryAllByText('Grid trash me')).toHaveLength(0));
  });

  it('is hidden for a Space editor who is not a manager, and shown to the manager', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');

    // David edits in Engineering (default access) but does not manage it: the server refuses his
    // trash, so the menu does not offer it. Rename is there, so the menu really opened.
    act(() => switchToUser!(DAVID_ID));
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await screen.findByText('Q4 Product Launch Plan');
    await openRowMenu('Q4 Product Launch Plan');
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Move to Trash' })).toHaveLength(0);
    await userEvent.keyboard('{Escape}');

    // Jordan leads Engineering, so Jordan manages the Space and may trash its assets.
    act(() => switchToUser!(JORDAN_ID));
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await screen.findByText('Q4 Product Launch Plan');
    await openRowMenu('Q4 Product Launch Plan');
    expect(await screen.findByRole('menuitem', { name: 'Move to Trash' })).toBeTruthy();
  });

  it('is hidden on the grid for a Space editor who is not a manager', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(DAVID_ID));
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    const heading = await screen.findByRole('heading', { name: 'Q4 Product Launch Plan' });
    const card = heading.closest('div.group')!;
    await userEvent.click(within(card).getByRole('button', { name: 'More actions' }));
    // Rename proves the card menu really opened; Move to Trash is the gate.
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Move to Trash' })).toHaveLength(0);
  });

  it('trashing the open file closes it back to Drive, saying so', async () => {
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await userEvent.click(await screen.findByText('Personal Q1 Leadership Scratchpad'));
    await userEvent.click(await screen.findByRole('button', { name: 'Move to Trash' }));
    expect(await screen.findByText(/The file was open, so it closed\./)).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 1, name: 'My Drive' })).toBeTruthy();
  });

  it('the open file header hides Move to Trash for a Space editor who is not a manager', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(DAVID_ID));
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    // The header really mounted (David may share a Space editor's file); its Trash gate is off.
    expect(await screen.findByRole('button', { name: 'Share' })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Move to Trash' })).toHaveLength(0);
  });

  it('is hidden for a company Space viewer and shown to the org admin', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');

    // David only views the company Space: Open proves the menu opened, Trash is not offered.
    act(() => switchToUser!(DAVID_ID));
    act(() => setSelectedSpace!(COMPANY_SPACE_ID));
    await screen.findByText('Employee handbook');
    await openRowMenu('Employee handbook');
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Move to Trash' })).toHaveLength(0);
    await userEvent.keyboard('{Escape}');

    // Chris is an org admin, whom the server derives as a manager of company Spaces.
    act(() => switchToUser!(CHRIS_ID));
    act(() => setSelectedSpace!(COMPANY_SPACE_ID));
    await screen.findByText('Employee handbook');
    await openRowMenu('Employee handbook');
    expect(await screen.findByRole('menuitem', { name: 'Move to Trash' })).toBeTruthy();
  });

  it('is hidden for a guest viewing a shared doc', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(TAYLOR_ID));
    await userEvent.click(screen.getByRole('button', { name: 'Shared with Me' }));
    await screen.findByText('Northstar Enterprise Pilot Scope & SAML Guide');
    await openRowMenu('Northstar Enterprise Pilot Scope & SAML Guide');
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Move to Trash' })).toHaveLength(0);
  });

  it('is hidden for a direct editor grant in My Drive', async () => {
    const id = await createBase('Granted editor file');
    await apiPost(`/v1/workspace/assets/${id}/grants`, { email: 'david@rantai.test', role: 'editor' });
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(DAVID_ID));
    await userEvent.click(screen.getByRole('button', { name: 'Shared with Me' }));
    await screen.findByText('Granted editor file');
    await openRowMenu('Granted editor file');
    // Rename proves the grant really reads editor; Trash still follows owner-or-manager only.
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Move to Trash' })).toHaveLength(0);
  });

  it('is hidden for a direct editor grant on a Space asset', async () => {
    const created = await apiPost('/v1/workspace/assets', {
      kind: 'base',
      title: 'Granted Space file',
      spaceId: ENGINEERING_SPACE_ID,
    });
    await apiPost(`/v1/workspace/assets/${created.id as string}/grants`, {
      email: 'elena@rantai.test',
      role: 'editor',
    });
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(ELENA_ID));
    await userEvent.click(screen.getByRole('button', { name: 'Shared with Me' }));
    await screen.findByText('Granted Space file');
    await openRowMenu('Granted Space file');
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Move to Trash' })).toHaveLength(0);
  });
});

describe('a refused mutation on a trashed asset', () => {
  it('a refused rename shows the asset_trashed message, not a generic error', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'PATCH' && req.path.startsWith('/v1/workspace/assets/')) {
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
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByText('Personal Q1 Leadership Scratchpad');
    await openRowMenu('Personal Q1 Leadership Scratchpad');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename' });
    const input = within(dialog).getByLabelText('New name');
    fireEvent.change(input, { target: { value: 'Renamed scratchpad' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));
    expect(await within(dialog).findByText(ERROR_CODES.asset_trashed.message)).toBeTruthy();
  });
});

describe('the storage bar', () => {
  const storageRewrite = (storage: Record<string, number>): DemoRewrite => (req, body) =>
    req.method === 'GET' && req.path === '/v1/workspace/storage' ? storage : body;

  it('shows used of limit with the Active and Trash segments and legend', async () => {
    mountDrive(
      driveRuntime([], storageRewrite({ usedBytes: 100 * MB, activeBytes: 60 * MB, trashBytes: 40 * MB, limitBytes: 200 * MB }))
    );
    await screen.findByRole('table');
    const meter = await screen.findByRole('meter', { name: 'Organization storage' });
    expect(meter.getAttribute('aria-valuenow')).toBe('50');
    expect(meter.getAttribute('aria-valuetext')).toBe('100 MB of 200 MB used');
    const segments = Array.from(meter.children) as HTMLElement[];
    expect(segments.map((s) => s.style.width)).toEqual(['30%', '20%']);
    expect(screen.getByText('Active 60 MB')).toBeTruthy();
    expect(screen.getByText('Trash 40 MB')).toBeTruthy();
  });

  it('with no limit configured shows only the used line, no meter', async () => {
    mountDrive(
      driveRuntime(
        [],
        storageRewrite({ usedBytes: 100 * MB, activeBytes: 60 * MB, trashBytes: 40 * MB, limitBytes: NO_LIMIT })
      )
    );
    await screen.findByRole('table');
    expect(await screen.findByText('100 MB used')).toBeTruthy();
    expect(screen.queryAllByRole('meter')).toHaveLength(0);
  });

  it('a guest gets no bar and no storage call', async () => {
    // A guest session from the start, as a signed-in guest has: the bar renders nothing and
    // the hook never calls /storage (the demo harness's persona switch is mid-session, so the
    // full-shell guest case is covered by the hook's own guest test in useWorkspaceTrash).
    const guestMe = { ...ME, organization: { ...ME.organization, role: 'guest' as const } };
    const { calls } = scriptedMount(
      <DriveStorageBar />,
      {
        'GET /v1/workspace/storage': () =>
          Response.json({ usedBytes: 1, activeBytes: 1, trashBytes: 0, limitBytes: 100 }),
      },
      { me: guestMe }
    );
    await tick(50);
    expect(calls).toEqual([]);
    expect(screen.queryAllByRole('meter')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('used');
  });

  it('a guest persona on the demo door keeps the sidebar, with no bar and no storage call', async () => {
    // A persona switch keeps the session's `me`, so the hook's session check still sees the
    // member: only the call-site gate on the persona stops the bar (and its cached figures).
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    recorded.length = 0;
    act(() => switchToUser!(TAYLOR_ID));

    expect(await screen.findByRole('button', { name: 'Trash' })).toBeTruthy();
    await tick(150);
    expect(recorded.filter((r) => r.path.includes('/v1/workspace/storage'))).toEqual([]);
    expect(screen.queryAllByRole('meter')).toHaveLength(0);
    expect(screen.queryAllByText(/used/)).toHaveLength(0);
  });

  it('switching to a guest persona after figures load takes the loaded bar away', async () => {
    mountDrive(
      driveRuntime([], storageRewrite({ usedBytes: 100 * MB, activeBytes: 60 * MB, trashBytes: 40 * MB, limitBytes: 200 * MB })),
      { extra: <PersonaSwitcher /> }
    );
    await screen.findByRole('table');
    expect(await screen.findByRole('meter', { name: 'Organization storage' })).toBeTruthy();
    expect(screen.getByText('100 MB of 200 MB used')).toBeTruthy();

    act(() => switchToUser!(TAYLOR_ID));
    await waitFor(() =>
      expect(screen.queryAllByRole('meter', { name: 'Organization storage' })).toHaveLength(0)
    );
    expect(screen.queryAllByText(/used/)).toHaveLength(0);
  });

  it('disabling the bar with figures already loaded hides it, cached figures included', async () => {
    // The full-shell switch above also rotates the session epoch, which clears the figures
    // by itself; this rerender isolates the bar's own gate on cached data.
    const view = scriptedMount(<DriveStorageBar enabled />, {
      'GET /v1/workspace/storage': () =>
        Response.json({ usedBytes: 100 * MB, activeBytes: 60 * MB, trashBytes: 40 * MB, limitBytes: 200 * MB }),
    });
    expect(await screen.findByRole('meter', { name: 'Organization storage' })).toBeTruthy();
    view.rerender(<DriveStorageBar enabled={false} />);
    await waitFor(() =>
      expect(screen.queryAllByRole('meter', { name: 'Organization storage' })).toHaveLength(0)
    );
    expect(screen.queryAllByText(/used/)).toHaveLength(0);
  });
});

describe('the storage-limit banner', () => {
  it('its Empty Trash link opens the Trash view, not the purge', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/uploads') {
        throw new ApiError({
          status: 409,
          code: 'workspace_storage_limit_reached',
          message: ERROR_CODES.workspace_storage_limit_reached.message,
        });
      }
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, refuse));
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Upload files' }));
    const input = document.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    const file = new File(['%PDF-1.7 drive upload'], 'big.pdf', { type: 'application/pdf' });
    await fireEvent.change(input!, { target: { files: [file] } });
    await screen.findByRole('button', { name: 'Dismiss upload of big.pdf' });

    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain(ERROR_CODES.workspace_storage_limit_reached.message);
    await userEvent.click(within(banner).getByRole('button', { name: 'Empty Trash' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Trash' })).toBeTruthy();
    expect(await screen.findByText('Trash is empty')).toBeTruthy();
    expect(recorded.filter((r) => r.path === '/v1/workspace/trash/empty')).toEqual([]);
  });
});

describe('closed kinds in Trash', () => {
  const trashed = (kind: string): AssetResponse =>
    ({
      id: 'asset-1',
      kind,
      title: 'Plan',
      owner: { id: ME.id, displayName: ME.displayName },
      space: null,
      aiExcluded: false,
      spaceScope: 'my_drive',
      isStarred: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      trashedAt: '2026-01-02T00:00:00.000Z',
      purgeAt: '2026-02-01T00:00:00.000Z',
      access: { role: 'owner', canRename: false, canMove: false, canShare: false, canDuplicate: false },
      fileSummary: null,
      currentVersion: null,
    }) as unknown as AssetResponse;

  it('the trashed view of a closed kind offers no Restore, and says why, to its owner', async () => {
    scriptedMount(
      <TrashedAssetView
        asset={trashed('doc')}
        currentUserId={ME.id}
        spacesById={new Map()}
        onBack={() => {}}
        onBackToDrive={() => {}}
      />,
      {}
    );
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Back to Trash' })).toBeTruthy();
    expect(screen.getByText('This type of file can no longer be restored.')).toBeTruthy();
    expect(screen.queryAllByText('Only the owner or a Space manager can restore this file.')).toHaveLength(0);
  });

  it('the trashed view of a closed kind says why to a viewer too', async () => {
    const viewed = {
      ...trashed('sheet'),
      owner: { id: 'someone-else', displayName: 'Someone Else' },
      access: { role: 'viewer', canRename: false, canMove: false, canShare: false, canDuplicate: false },
    } as unknown as AssetResponse;
    scriptedMount(
      <TrashedAssetView asset={viewed} currentUserId={ME.id} spacesById={new Map()} onBack={() => {}} />,
      {}
    );
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Restore' })).toHaveLength(0);
    expect(screen.getByText('This type of file can no longer be restored.')).toBeTruthy();
    expect(screen.queryAllByText('Only the owner or a Space manager can restore this file.')).toHaveLength(0);
  });

  it('the trashed view of a file still offers Restore', async () => {
    scriptedMount(
      <TrashedAssetView
        asset={trashed('file')}
        currentUserId={ME.id}
        spacesById={new Map()}
        onBack={() => {}}
        onBackToDrive={() => {}}
      />,
      {}
    );
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy();
  });

  it('the Trash row of a closed kind keeps Delete forever and drops Restore, while a form keeps both', async () => {
    for (const [kind, restoreOffered] of [
      ['doc', false],
      ['sheet', false],
      ['slide', false],
      ['form', true],
    ] as const) {
      scriptedMount(
        <TrashView
          assets={[trashed(kind)]}
          currentUserId={ME.id}
          spacesById={new Map()}
          onOpen={() => {}}
          hasMore={false}
          isFetchingNextPage={false}
          onShowMore={() => {}}
        />,
        {},
        { store: true }
      );
      const row = rowFor('Plan');
      expect(within(row).getByRole('button', { name: 'Delete forever' })).toBeTruthy();
      expect(within(row).queryAllByRole('button', { name: 'Restore' }).length > 0).toBe(restoreOffered);
      cleanup();
    }
  });

  it('trashing a document from the list menu offers no Undo', async () => {
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await openRowMenu('Personal Q1 Leadership Scratchpad');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to Trash' }));
    expect(await screen.findByText(/Moved “Personal Q1 Leadership Scratchpad” to Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Undo' })).toHaveLength(0);
  });
});
