// Row, card and menu actions on the API hooks: rename, duplicate, move, star, and New. Rights
// come from the server's `access`; refusals keep their dialog open with the server's error.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { AssetMoreMenu } from '../AssetMoreMenu';
import type { DriveAssetActions } from '../driveTypes';
import {
  driveRuntime,
  mountDrive,
  resetDemo,
  waitForRequest,
  ENGINEERING_SPACE_ID,
  PERSONAL_SCRATCHPAD_ID,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import { scriptedMount } from './scriptedMount';

afterEach(() => {
  cleanup();
  resetDemo();
});

/** The body rows of the list table. */
async function listRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('row').slice(1);
}

/** Opens My Drive and waits for its one seeded row. */
async function openMyDrive(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
  await screen.findByRole('heading', { level: 1, name: 'My Drive' });
  await screen.findByText('Personal Q1 Leadership Scratchpad');
  const rows = await listRows();
  return rows[0];
}

/** Opens the More actions menu of the (single) My Drive row. */
async function openRowMenu(): Promise<void> {
  const row = await openMyDrive();
  await userEvent.click(within(row).getByRole('button', { name: 'More actions' }));
}

/** Uploads a text file into My Drive and waits for its row: a file is the kind that can be copied. */
async function uploadNotesTxt(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Upload files' }));
  const input = document.querySelector('input[type="file"]');
  expect(input).toBeTruthy();
  await fireEvent.change(input!, { target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] } });
  await waitFor(() => {
    expect(screen.queryAllByRole('progressbar').length).toBe(0);
  });
  const table = await screen.findByRole('table');
  await waitFor(() => {
    expect(within(table).getByText('notes.txt')).toBeTruthy();
  });
}

/** Opens the More actions menu of the uploaded notes.txt row. */
async function openUploadedMenu(): Promise<void> {
  const table = await screen.findByRole('table');
  const row = within(table)
    .getAllByRole('row')
    .find((r) => (r.textContent ?? '').includes('notes.txt'))!;
  await userEvent.click(within(row).getByRole('button', { name: 'More actions' }));
}

describe('Drive row actions on the API hooks', () => {
  it('renames a file from its menu: trimmed, saved on the server, and the list follows', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await openRowMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));

    const input = await screen.findByLabelText('New name');
    await userEvent.clear(input);
    await userEvent.type(input, '  Renamed Scratchpad  ');
    await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

    expect(await screen.findByText('Renamed Scratchpad')).toBeTruthy();
    const patch = await waitForRequest(
      recorded,
      (r) => r.method === 'PATCH' && r.path.includes(PERSONAL_SCRATCHPAD_ID)
    );
    expect((patch.body as { title?: string }).title).toBe('Renamed Scratchpad');
  });

  it('refuses an empty rename without asking the server', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await openRowMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));

    const input = await screen.findByLabelText('New name');
    await userEvent.clear(input);
    expect(screen.getByRole('button', { name: 'Rename' }).hasAttribute('disabled')).toBe(true);
    expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
    expect(screen.getByLabelText('New name')).toBeTruthy();
  });

  it('a refused rename stays open with the server error', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'PATCH') {
        throw new ApiError({
          status: 403,
          code: 'permission_denied',
          message: 'Renaming is not allowed here.',
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await listRows();
    await openRowMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));

    const input = await screen.findByLabelText('New name');
    await userEvent.clear(input);
    await userEvent.type(input, 'Forbidden Name');
    await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Renaming is not allowed here.');
    expect(screen.getByLabelText('New name')).toBeTruthy();
  });

  it('duplicate asks the server, and the copy joins the list', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await uploadNotesTxt();
    const listed = await demoRuntime!.fetch('/v1/workspace/assets?view=my_drive&limit=100');
    const uploaded = ((await listed.json()) as { data: { id: string; title: string }[] }).data.find(
      (a) => a.title === 'notes.txt'
    )!;
    await openUploadedMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));

    expect(await screen.findByText('Copy of notes.txt')).toBeTruthy();
    await waitForRequest(
      recorded,
      (r) => r.method === 'POST' && r.path === `/v1/workspace/assets/${uploaded.id}/duplicate`
    );
  });

  it('a refused duplicate shows the server error as a toast, and no copy', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path.includes('/duplicate')) {
        throw new ApiError({
          status: 409,
          code: 'conflict',
          message: 'This type of file cannot be copied yet.',
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await listRows();
    await uploadNotesTxt();
    await openUploadedMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));

    expect(await screen.findByText(/cannot be copied/)).toBeTruthy();
    expectAbsent(screen.queryByText('Copy of notes.txt'));
  });

  it('moves a file to a Space from its menu, and the Space list gains it', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await openRowMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to Space...' }));

    const dialog = await screen.findByRole('dialog', { name: 'Move to Space' });
    await userEvent.click(within(dialog).getByRole('button', { name: /Engineering/ }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('dialog', { name: 'Move to Space' }))
    );
    const move = await waitForRequest(
      recorded,
      (r) => r.method === 'POST' && r.path.includes('/move')
    );
    expect((move.body as { spaceId?: string }).spaceId).toBe(ENGINEERING_SPACE_ID);

    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    expect(
      await screen.findByText('Personal Q1 Leadership Scratchpad')
    ).toBeTruthy();
  });

  it('a refused move stays open with the server error', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path.includes('/move')) {
        throw new ApiError({
          status: 403,
          code: 'permission_denied',
          message: 'You cannot move this file there.',
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await listRows();
    await openRowMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to Space...' }));

    const dialog = await screen.findByRole('dialog', { name: 'Move to Space' });
    await userEvent.click(within(dialog).getByRole('button', { name: /Engineering/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('You cannot move this file there.');
    expect(screen.getByRole('dialog', { name: 'Move to Space' })).toBeTruthy();
  });

  it('a move that is still running keeps its dialog, so a late refusal is shown', async () => {
    let refuse = () => {};
    const gate = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    const rewrite: DemoRewrite = async (req, body) => {
      if (req.method !== 'POST' || !req.path.endsWith('/move')) return body;
      await gate;
      throw new ApiError({ status: 403, code: 'permission_denied', message: 'You do not have permission to do this.' });
    };
    mountDrive(driveRuntime([], rewrite));
    await listRows();
    await openRowMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /Move to Space/ }));
    const dialog = await screen.findByRole('dialog');
    const current = await within(dialog).findByRole('button', { name: /My Drive \(No Space\)/ });
    expect(current.getAttribute('aria-current')).toBe('true');
    await userEvent.click(within(dialog).getByRole('button', { name: /^Engineering/ }));
    await userEvent.keyboard('{Escape}');
    refuse();
    expect((await within(dialog).findByRole('alert')).textContent).toContain('permission');
  });

  it('star and unstar go to the server and the Starred section follows', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    const row = await openMyDrive();

    await userEvent.click(within(row).getByRole('button', { name: 'Star file' }));
    await waitForRequest(recorded, (r) => r.method === 'PUT' && r.path.includes('/star'));

    await userEvent.click(screen.getByRole('button', { name: 'Starred' }));
    expect(await screen.findByText('Personal Q1 Leadership Scratchpad')).toBeTruthy();

    const starredRow = (await listRows()).find((r) =>
      (r.textContent ?? '').includes('Personal Q1')
    )!;
    await userEvent.click(within(starredRow).getByRole('button', { name: 'Unstar file' }));
    await waitForRequest(recorded, (r) => r.method === 'DELETE' && r.path.includes('/star'));
    await waitFor(() =>
      expectAbsent(screen.queryByText('Personal Q1 Leadership Scratchpad'))
    );
  });

  it('a viewer row offers Open and Star only: no Rename, Duplicate or Move', async () => {
    const asViewer: DemoRewrite = (req, body) => {
      if (req.method === 'GET' && req.path.startsWith('/v1/workspace/assets?')) {
        const page = body as { data: AssetResponse[]; nextCursor: string | null };
        return {
          ...page,
          data: page.data.map((a) =>
            a.id === PERSONAL_SCRATCHPAD_ID
              ? {
                  ...a,
                  access: {
                    ...a.access,
                    role: 'viewer',
                    canRename: false,
                    canMove: false,
                    canDuplicate: false,
                  },
                }
              : a
          ),
        };
      }
      return body;
    };
    mountDrive(driveRuntime([], asViewer));
    await listRows();
    await openRowMenu();
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent?.trim());
    expect(items).toContain('Open');
    expect(items).toContain('Star');
    expect(items).not.toContain('Rename');
    expect(items).not.toContain('Duplicate');
    expect(items.some((t) => t?.startsWith('Move to Space'))).toBe(false);
  });

  it('New creates a Form in My Drive on the server and opens it by the returned id', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));

    const headings = await screen.findAllByRole(
      'heading',
      { level: 1, name: 'Untitled Form' },
      { timeout: 10000 }
    );
    expect(headings.length).toBeGreaterThan(0);
    const create = await waitForRequest(
      recorded,
      (r) => r.method === 'POST' && r.path === '/v1/workspace/assets'
    );
    expect(create.body).toMatchObject({
      kind: 'form',
      title: 'Untitled Form',
      spaceId: null,
    });
  }, 30000);

  it('New creates a Form inside the selected Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    await screen.findByRole('heading', { level: 1, name: 'Engineering' });
    await listRows();

    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));

    const headings = await screen.findAllByRole('heading', {
      level: 1,
      name: 'Untitled Form',
    });
    expect(headings.length).toBeGreaterThan(0);
    const create = await waitForRequest(
      recorded,
      (r) => r.method === 'POST' && r.path === '/v1/workspace/assets'
    );
    expect(create.body).toMatchObject({
      kind: 'form',
      title: 'Untitled Form',
      spaceId: ENGINEERING_SPACE_ID,
    });
  });

  it('a failed New shows the error toast and opens nothing', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/assets') {
        throw new ApiError({
          status: 403,
          code: 'permission_denied',
          message: 'Creating files here is not allowed.',
        });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));

    expect(await screen.findByText('Creating files here is not allowed.')).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Untitled Form' }));
  });
});

describe('Duplicate in the row menu by kind', () => {
  const menuAsset = (kind: string): AssetResponse =>
    ({
      id: 'asset-1',
      kind,
      title: 'Plan',
      owner: { id: 'owner-1', displayName: 'Owner' },
      space: null,
      aiExcluded: false,
      spaceScope: 'my_drive',
      isStarred: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      trashedAt: null,
      purgeAt: null,
      access: { role: 'owner', canRename: true, canMove: true, canShare: true, canDuplicate: true },
      fileSummary: null,
      currentVersion: null,
    }) as unknown as AssetResponse;

  const actions: DriveAssetActions = {
    open: () => {},
    toggleStar: () => {},
    share: () => {},
    linkToProject: () => {},
    moveToSpace: () => {},
    rename: () => {},
    duplicate: () => {},
    download: () => {},
    trash: () => {},
    toggleAiExclusion: () => {},
  };

  it('offers no Duplicate for a closed kind, and keeps it for a file, base and form', async () => {
    for (const [kind, offered] of [
      ['doc', false],
      ['sheet', false],
      ['slide', false],
      ['file', true],
      ['base', true],
      ['form', true],
    ] as const) {
      scriptedMount(
        <TooltipProvider>
          <AssetMoreMenu asset={menuAsset(kind)} showProjects={false} actions={actions} />
        </TooltipProvider>,
        {}
      );
      await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
      expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
      expect(screen.queryByRole('menuitem', { name: 'Duplicate' }) !== null).toBe(offered);
      cleanup();
    }
  });
});
