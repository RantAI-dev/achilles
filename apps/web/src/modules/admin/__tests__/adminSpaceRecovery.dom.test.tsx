// The Admin "Teams & Spaces" recovery section: a locked Space is listed for an org owner
// with its file count, taking it over posts the recovery and the section clears; with
// nothing locked (or no right to recover) the section never renders.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, ME, envelope, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { AdminModule } from '../AdminModule';

const AT = '2026-11-11T08:30:00.000Z';
const LOCKED_SPACE_ID = '0193b2c4-0000-7000-8000-000000000301';
const GRACE = {
  id: '0193b2c4-0000-7000-8000-0000000000a1',
  displayName: 'Grace Hopper',
  email: 'grace@example.test',
  role: 'member' as const,
  managerId: null,
  teamIds: [] as string[],
};

function setup(extra: Record<string, Route> = {}) {
  const features = ['admin', 'admin.teams', 'contacts', 'workspace', 'tasks', 'calendar.settings'];
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [] },
            GRACE,
          ],
          nextCursor: null,
        }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/workspace/spaces?limit=100': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/workspace/settings': () =>
        Response.json({ spaceCreationPolicy: 'admins_and_leads', canCreateSpace: true }),
      ...extra,
    },
    { migrated: features }
  );
  runtime.setCapabilities(features);
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <AdminModule />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { calls, unmount: view.unmount };
}

afterEach(async () => {
  cleanup();
  await tick(10);
});

describe('AdminModule Space recovery section', () => {
  it('lists a locked Space and takes it over, then clears', async () => {
    let recovered = false;
    const locked = {
      id: LOCKED_SPACE_ID,
      name: 'Locked Legacy',
      visibility: 'team',
      legacyBroken: true,
      assetCount: 3,
    };
    const { calls } = setup({
      'GET /v1/workspace/spaces/recovery?limit=100': () =>
        Response.json(recovered ? { data: [], nextCursor: null } : { data: [locked], nextCursor: null }),
      [`POST /v1/workspace/spaces/${LOCKED_SPACE_ID}/recover`]: () => {
        recovered = true;
        return Response.json({
          id: LOCKED_SPACE_ID,
          name: 'Locked Legacy',
          description: '',
          visibility: 'private',
          defaultAccess: 'edit',
          teamId: null,
          icon: 'lock',
          access: { role: 'manager', canManage: true, canCreateAssets: true },
          createdAt: AT,
          updatedAt: AT,
        });
      },
    });

    expect(await screen.findByRole('heading', { name: 'Spaces needing recovery' })).toBeTruthy();
    expect(screen.getByText('Locked Legacy')).toBeTruthy();
    expect(screen.getByText('Team Space · no team')).toBeTruthy();
    expect(screen.getByText('3 files')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Take over Locked Legacy' }));
    expect(calls.some((c) => c.key === `POST /v1/workspace/spaces/${LOCKED_SPACE_ID}/recover`)).toBe(true);

    await waitFor(() => {
      expectAbsent(screen.queryByRole('heading', { name: 'Spaces needing recovery' }));
    });
  });

  it('surfaces a failed recovery list with a retry instead of hiding it', async () => {
    let failList = true;
    setup({
      'GET /v1/workspace/spaces/recovery?limit=100': () => {
        if (failList) return envelope(403, 'permission_denied');
        return Response.json({
          data: [
            {
              id: LOCKED_SPACE_ID,
              name: 'Locked Legacy',
              visibility: 'team',
              legacyBroken: true,
              assetCount: 3,
            },
          ],
          nextCursor: null,
        });
      },
    });

    const alert = await screen.findByText(/Could not load locked Spaces/, {}, { timeout: 3000 });
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('Could not load locked Spaces');
    failList = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'Take over Locked Legacy' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Retry' }));
  });

  it('renders nothing when no Space needs recovery', async () => {
    setup({
      'GET /v1/workspace/spaces/recovery?limit=100': () => Response.json({ data: [], nextCursor: null }),
    });
    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' })).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Spaces needing recovery' }));
    expectAbsent(screen.queryByRole('button', { name: /Take over/ }));
  });
});
