// Admin "Teams & Spaces" on the API hooks: the Spaces list and its count card read the server
// list (what this caller can see, never an org total), Manage follows the row's access, and the
// creation policy writes through the settings hook with its refusal shown and reverted.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../../api/errors';
import { useAchilles } from '../../../store/AchillesContext';
import {
  CHRIS_ID,
  DAVID_ID,
  ENGINEERING_SPACE_ID,
  PersonaSwitcher,
  driveRuntime,
  mountDrive,
  resetDemo,
  switchToUser,
  waitForRequest,
  type DemoRewrite,
  type RecordedRequest,
} from '../../workspace/drive/__tests__/demoDriveHarness';

type Achilles = ReturnType<typeof useAchilles>;
let achilles: Achilles | null = null;

function NavProbe() {
  achilles = useAchilles();
  return null;
}

afterEach(() => {
  cleanup();
  resetDemo();
  achilles = null;
});

function mountAdminAs(personaId: string, recorded: RecordedRequest[], rewrite?: DemoRewrite) {
  mountDrive(driveRuntime(recorded, rewrite), {
    extra: (
      <>
        <PersonaSwitcher />
        <NavProbe />
      </>
    ),
  });
  act(() => switchToUser!(personaId));
  act(() => {
    achilles!.setActiveModule('admin');
    achilles!.setAdminTab('teams');
  });
}

const spacesListRequest = (r: RecordedRequest) =>
  r.method === 'GET' && r.path.startsWith('/v1/workspace/spaces?');

/** The row of one Space in the Spaces list; teams have their own rows and Manage buttons above it. */
async function spaceRow(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name: 'Workspace Spaces' });
  const card = heading.closest<HTMLElement>('.rounded-lg')!;
  return (await within(card).findByText(name)).closest<HTMLElement>('.px-4')!;
}

describe('Admin Spaces list', () => {
  it('lists what the caller can see, counts it as such, and shows no asset counts', async () => {
    const recorded: RecordedRequest[] = [];
    mountAdminAs(CHRIS_ID, recorded);

    const row = await spaceRow('Engineering');
    expect(within(row).getByRole('button', { name: /^Manage/ })).toBeTruthy();
    expect(within(row).getByRole('button', { name: /^Open/ })).toBeTruthy();
    expect(screen.getByText('Spaces you can see')).toBeTruthy();
    expect(screen.queryAllByText(/^\d+ files?$/)).toHaveLength(0);
  });

  it('Manage appears only where the row access says canManage', async () => {
    const recorded: RecordedRequest[] = [];
    const rewrite: DemoRewrite = (req, body) => {
      const page = body as { data?: Array<{ id: string; access: { canManage: boolean } }> };
      if (req.method === 'GET' && Array.isArray(page?.data)) {
        return {
          ...page,
          data: page.data.map((s) =>
            s.id === ENGINEERING_SPACE_ID ? { ...s, access: { ...s.access, canManage: false } } : s
          ),
        };
      }
      return body;
    };
    mountAdminAs(CHRIS_ID, recorded, rewrite);
    const refused = await spaceRow('Engineering');
    expect(within(refused).queryAllByRole('button', { name: /^Manage/ })).toHaveLength(0);
    expect(within(refused).getByRole('button', { name: /^Open/ })).toBeTruthy();
    const managed = await spaceRow('Finance & Ops');
    expect(within(managed).getByRole('button', { name: /^Manage/ })).toBeTruthy();
  });
});

describe('Space creation policy', () => {
  it('a refused change shows the error and the old value', async () => {
    const recorded: RecordedRequest[] = [];
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method === 'PATCH' && req.path.startsWith('/v1/workspace/settings')) {
        throw new ApiError({
          status: 403,
          code: 'permission_denied',
          message: 'Only organization admins can change this policy.',
        });
      }
      return body;
    };
    mountAdminAs(CHRIS_ID, recorded, rewrite);
    const policy = await screen.findByRole('combobox', { name: 'Space creation policy' });
    await userEvent.click(policy);
    await userEvent.click(await screen.findByRole('option', { name: 'Org Admins Only' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Only organization admins can change this policy.'
    );
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Space creation policy' }).textContent).toContain(
        'Admins & Team Leads'
      )
    );
  });

  it('allowing all members makes New Space appear for a plain member', async () => {
    const recorded: RecordedRequest[] = [];
    mountAdminAs(CHRIS_ID, recorded);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Space creation policy' }));
    await userEvent.click(await screen.findByRole('option', { name: 'All Workspace Members' }));
    const patch = await waitForRequest(
      recorded,
      (r) => r.method === 'PATCH' && r.path.startsWith('/v1/workspace/settings')
    );
    expect(patch.body).toEqual({ spaceCreationPolicy: 'all_members' });

    act(() => switchToUser!(DAVID_ID));
    act(() => achilles!.setActiveModule('workspace'));
    expect(await screen.findByRole('button', { name: 'New Space' })).toBeTruthy();
  });
});

describe('Create Team', () => {
  it('sends autoSpace to the server and refreshes the Spaces list after', async () => {
    const recorded: RecordedRequest[] = [];
    mountAdminAs(CHRIS_ID, recorded);
    await screen.findByRole('heading', { name: 'Teams & Spaces' });
    await waitForRequest(recorded, spacesListRequest);
    const listsBefore = recorded.filter(spacesListRequest).length;

    await userEvent.click(screen.getByRole('button', { name: 'New Team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Team' });
    await userEvent.type(within(dialog).getByLabelText('Team Name'), 'Naval Ops');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Team' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/teams');
    expect(post.body).toMatchObject({ name: 'Naval Ops', autoSpace: true });
    await waitFor(() =>
      expect(recorded.filter(spacesListRequest).length).toBeGreaterThan(listsBefore)
    );
    expect(
      recorded.some((r) => r.method === 'POST' && r.path === '/v1/workspace/spaces')
    ).toBe(false);
  });

  it('cannot be closed while the create runs, and then shows the refusal', async () => {
    let refuse = () => {};
    const held: DemoRewrite = (req, body) =>
      req.method === 'POST' && req.path === '/v1/teams'
        ? new Promise((_, reject) => {
            refuse = () => reject(new ApiError({ status: 409, code: 'conflict', message: 'This handle is taken.' }));
          })
        : body;
    const recorded: RecordedRequest[] = [];
    mountAdminAs(CHRIS_ID, recorded, held);
    await userEvent.click(await screen.findByRole('button', { name: 'New Team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Team' });
    await userEvent.click(within(dialog).getByLabelText('Team Name'));
    await userEvent.paste('Naval Ops');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Team' }));
    await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/teams');
    await userEvent.keyboard('{Escape}');
    expect(dialog.isConnected).toBe(true);
    refuse();
    expect((await within(dialog).findByRole('alert')).textContent).toBe('This handle is taken.');
  });
});
