import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { SpaceResponse } from '../../../api/clients/workspace';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, scriptedRuntime, type Route } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { expectAbsent } from '../../../test/expectAbsent';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { SpaceDeleteSection } from '../SpaceDeleteSection';

const SPACE_ID = '0193b2c4-0000-7000-8000-000000000401';
const DELETE_KEY = `DELETE /v1/workspace/spaces/${SPACE_ID}`;

function space(overrides: Partial<SpaceResponse> = {}): SpaceResponse {
  return {
    id: SPACE_ID,
    name: 'Aurora Room',
    description: '',
    visibility: 'private',
    defaultAccess: 'edit',
    teamId: null,
    isTeamDefault: false,
    icon: 'lock',
    createdAt: '2026-11-11T08:30:00.000Z',
    updatedAt: '2026-11-11T08:30:00.000Z',
    access: { role: 'manager', canManage: true, canCreateAssets: true },
    ...overrides,
  };
}

function mount(routes: Record<string, Route>, view: SpaceResponse, onDeleted: () => void) {
  const features = ['workspace'];
  const { runtime, calls } = scriptedRuntime(routes, { migrated: features });
  runtime.setCapabilities(features);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <SpaceDeleteSection space={view} onDeleted={onDeleted} />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return calls;
}

function armDelete(name: string) {
  const input = screen.getByLabelText(`Type ${name} to confirm`);
  fireEvent.change(input, { target: { value: name } });
  return screen.getByRole('button', { name: 'Delete Space' });
}

describe('SpaceDeleteSection', () => {
  it('enables Delete only on the exact Space name, then deletes and closes', async () => {
    let deleted = false;
    const calls = mount(
      {
        [DELETE_KEY]: () => {
          deleted = true;
          return new Response(null, { status: 204 });
        },
      },
      space(),
      () => {
        deleted = true;
      },
    );
    const button = screen.getByRole('button', { name: 'Delete Space' });
    expect(button).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('Type Aurora Room to confirm'), {
      target: { value: 'Aurora' },
    });
    expect(button).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('Type Aurora Room to confirm'), {
      target: { value: 'Aurora Room' },
    });
    expect(button).toHaveProperty('disabled', false);

    fireEvent.click(button);
    await waitFor(() => expect(deleted).toBe(true));
    expect(calls.some((c) => c.key === DELETE_KEY)).toBe(true);
  });

  it('is absent for someone who cannot manage the Space', () => {
    mount(
      {},
      space({ access: { role: 'viewer', canManage: false, canCreateAssets: false } }),
      () => {},
    );
    expectAbsent(screen.queryByRole('button', { name: 'Delete Space' }));
    expectAbsent(screen.queryByLabelText(/Type .* to confirm/));
  });

  it('explains a team default Space and keeps Delete disabled', () => {
    mount({}, space({ isTeamDefault: true }), () => {});
    expect(screen.getByText(/team's default Space/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete Space' })).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Type Aurora Room to confirm')).toHaveProperty('disabled', true);
  });

  it.each([
    ['space_team_default', 'Unlink it from the team'],
    ['space_not_empty', 'including files in Trash'],
    ['space_legal_hold', 'legal hold'],
  ] as const)('shows the remedy for a %s refusal and stays open', async (code, remedy) => {
    let closed = false;
    mount(
      {
        [DELETE_KEY]: () => envelope(409, code),
      },
      space(),
      () => {
        closed = true;
      },
    );
    fireEvent.click(armDelete('Aurora Room'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(remedy);
    expect(closed).toBe(false);
  });
});
