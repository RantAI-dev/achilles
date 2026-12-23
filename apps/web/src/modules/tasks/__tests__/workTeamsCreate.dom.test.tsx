import { expectAbsent } from '../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { DirectorySyncBridge } from '../../../store/DirectorySyncBridge';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { CreateWorkTeamDialog } from '../workTeams/ui/CreateWorkTeamDialog';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import type { ContextKey } from '../workTeams/contract';

const Q4L = 'project:cd2950df-214e-5dc4-9888-99cb2f27d926';
const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const NEW_TEAM = '0193b2c4-0000-7000-8000-000000000777';
const AT = '2026-11-11T08:30:00.000Z';
const CAPS = ['contacts', 'tasks', 'workspace', 'admin', 'admin.teams'];

function buildServer(hold: { onTeams: boolean; started: boolean; release: (() => void) | null }) {
  const snap = seedWorkspaceDataSource.loadInitialSnapshot();
  const serverTeams = snap.teams.map((t) => ({
    id: t.id,
    handle: t.handle,
    name: t.name,
    description: t.description,
    leadId: t.leadId,
    autoSpace: false,
    defaultSpaceId: t.defaultSpaceId ?? null,
    memberCount: new Set([t.leadId, ...t.memberIds]).size,
    createdAt: AT,
    updatedAt: AT,
  }));
  const memberships = new Map<string, Set<string>>(
    snap.teams.map((t) => [t.id, new Set([t.leadId, ...t.memberIds])] as const)
  );
  const directory = () =>
    snap.users.map((u) => ({
      id: u.id,
      displayName: u.name,
      email: u.email,
      jobTitle: u.role,
      role: u.orgRole,
      managerId: u.managerId ?? null,
      departmentId: u.departmentId || null,
      teamIds: [...memberships.entries()].filter(([, ids]) => ids.has(u.id)).map(([id]) => id),
      timeZone: u.timezone || null,
      workingHours: null,
    }));
  const calls: { key: string; body: unknown }[] = [];
  const routes = {
    'GET /v1/contacts/directory?limit=200': () => Response.json({ data: directory(), nextCursor: null }),
    'GET /v1/departments?limit=200': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/teams?limit=200': async () => {
      if (hold.onTeams) {
        hold.onTeams = false;
        hold.started = true;
        await new Promise<void>((resolve) => {
          hold.release = resolve;
        });
      }
      return Response.json({ data: serverTeams, nextCursor: null });
    },
    'POST /v1/teams': (body: unknown) => {
      const b = body as { name: string; handle: string; leadId: string; memberIds?: string[]; autoSpace?: boolean };
      const created = {
        id: NEW_TEAM,
        handle: b.handle,
        name: b.name,
        description: '',
        leadId: b.leadId,
        autoSpace: Boolean(b.autoSpace),
        defaultSpaceId: null,
        memberCount: new Set([b.leadId, ...(b.memberIds ?? [])]).size,
        createdAt: AT,
        updatedAt: AT,
      };
      serverTeams.push(created);
      memberships.set(NEW_TEAM, new Set([b.leadId, ...(b.memberIds ?? [])]));
      return Response.json(created, { status: 201 });
    },
  };
  return { routes, calls };
}

function DialogSurface({
  defaultContext,
  hold,
  assignTask,
}: {
  defaultContext: ContextKey;
  hold: Parameters<typeof buildServer>[0];
  assignTask?: { id: string; key?: string; title: string; assigneeId: string };
}) {
  const wt = useWorkTeams();
  const { setCurrentUserStatus, tasks } = useAchilles();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open new team
      </button>
      <button type="button" onClick={() => setCurrentUserStatus('busy')}>
        Touch context
      </button>
      <CreateWorkTeamDialog open={open} onOpenChange={setOpen} defaultContext={defaultContext} workTeams={wt} assignTask={assignTask} />
      <output
        data-testid="create-state"
        data-open={String(open)}
        data-page={wt.page ? `${wt.page.kind}:${wt.page.kind === 'team' ? wt.page.teamId : ''}` : ''}
        data-link={wt.links.map((l) => `${l.context}|${l.teamId}|${l.responsibility}|${l.contactId}|${JSON.stringify(l.roles)}`).join(';')}
        data-pending-hold={String(hold.onTeams)}
        data-assigned={assignTask ? String(tasks.find((t) => t.id === assignTask.id)?.teamId ?? '') : ''}
      />
    </>
  );
}

function mountCreate(opts: { defaultContext?: ContextKey; postError?: boolean; assignTask?: { id: string; key?: string; title: string; assigneeId: string } } = {}) {
  const hold = { onTeams: false, started: false, release: null as (() => void) | null };
  const { routes } = buildServer(hold);
  if (opts.postError) {
    (routes as Record<string, unknown>)['POST /v1/teams'] = () =>
      new Response(JSON.stringify({ error: { code: 'conflict', message: 'This handle is already taken in this organization.', requestId: 'r1' } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r1' },
      });
  }
  const scripted = scriptedRuntime(routes, {
    migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts', 'workspace'],
  });
  scripted.runtime.setCapabilities(CAPS);
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={CAPS} migrated={['admin', 'admin.teams', 'teams', 'contacts']}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <DirectorySyncBridge />
            <TooltipProvider>
              <DialogSurface defaultContext={opts.defaultContext ?? Q4L} hold={hold} assignTask={opts.assignTask} />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { view, calls: scripted.calls, hold };
}

describe('CreateWorkTeamDialog', () => {
  it('creates in People with autoSpace false, waits for the directory refresh, then links the default Delivery / Team lead participation', async () => {
    const user = userEvent.setup();
    const { calls, hold } = mountCreate();
    await user.click(screen.getByRole('button', { name: 'Open new team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New team' });
    expect(dialog.textContent).toContain('No Workspace Space is created.');
    expect(dialog.textContent).toContain('Delivery');
    expect(dialog.textContent).toContain('Team lead');
    expect(within(dialog).getByRole('combobox', { name: 'Team context' }).textContent).toContain('Q4 Launch');

    await user.type(within(dialog).getByLabelText('Team name'), 'Social Media');
    expect((within(dialog).getByPlaceholderText('social-media') as HTMLInputElement).value).toBe('social-media');
    // Hold the People teams refresh so the link must wait for it.
    hold.onTeams = true;
    await user.click(within(dialog).getByRole('button', { name: 'Create & link team' }));
    await waitFor(() => expect(hold.started).toBe(true));
    expect(calls.find((c) => c.key === 'POST /v1/teams')?.body).toEqual({
      name: 'Social Media',
      handle: 'social-media',
      description: '',
      leadId: ALEX,
      memberIds: [ALEX],
      autoSpace: false,
    });
    const linkBeforeRefresh = screen.getByTestId('create-state').dataset.link ?? '';
    const statusText = within(dialog).getByRole('status').textContent ?? '';
    expect(linkBeforeRefresh).not.toContain(NEW_TEAM);
    expect(statusText).toMatch(/Saving the team in People|Waiting for the directory refresh/);
    await act(async () => {
      hold.release?.();
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expectAbsent(screen.queryByRole('dialog', { name: 'New team' }));
    const state = screen.getByTestId('create-state');
    expect(state.dataset.link).toContain(`${Q4L}|${NEW_TEAM}|Delivery|${ALEX}|{"${ALEX}":"Team lead"}`);
    expect(state.dataset.page).toBe(`team:${NEW_TEAM}`);
  }, 25000);

  it('supports standalone teams with no context', async () => {
    const user = userEvent.setup();
    const { calls } = mountCreate();
    await user.click(screen.getByRole('button', { name: 'Open new team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New team' });
    await user.click(within(dialog).getByRole('combobox', { name: 'Team context' }));
    await user.click(await screen.findByRole('option', { name: /No context/ }));
    expect(dialog.textContent).toContain('It starts standalone with no product or project linked.');
    await user.type(within(dialog).getByLabelText('Team name'), 'Independent Guild');
    await user.click(within(dialog).getByRole('button', { name: 'Create team' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expectAbsent(screen.queryByRole('dialog', { name: 'New team' }));
    expect(calls.find((c) => c.key === 'POST /v1/teams')?.body).toMatchObject({
      name: 'Independent Guild',
      autoSpace: false,
    });
    expect(screen.getByTestId('create-state').dataset.link).not.toContain(NEW_TEAM);
  }, 25000);

  it('shows a failed People mutation in an alert and keeps the draft', async () => {
    const user = userEvent.setup();
    mountCreate({ postError: true });
    await user.click(screen.getByRole('button', { name: 'Open new team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New team' });
    await user.type(within(dialog).getByLabelText('Team name'), 'Launch Guild');
    await user.click(within(dialog).getByRole('button', { name: 'Create & link team' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('This handle is already taken in this organization.');
    expect((within(dialog).getByLabelText('Team name') as HTMLInputElement).value).toBe('Launch Guild');
    expect(screen.getByTestId('create-state').dataset.link).not.toContain(NEW_TEAM);
  }, 25000);

  it('confirms the assignee and assigns the task when creating a team from an item', async () => {
    const user = userEvent.setup();
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const task = snap.tasks.find((t) => t.projectId && t.assigneeId === ALEX)!;
    const assignTask = { id: task.id, key: task.key, title: task.title, assigneeId: task.assigneeId };
    mountCreate({ assignTask });
    await user.click(screen.getByRole('button', { name: 'Open new team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New team' });
    expect(dialog.textContent).toContain(task.key ?? task.title);
    expect(dialog.textContent).toContain('Alex Morgan joins as a member.');
    await user.click(within(dialog).getByRole('combobox', { name: 'Team context' }));
    await user.click(await screen.findByRole('option', { name: /No context/ }));
    await user.type(within(dialog).getByLabelText('Team name'), 'Launch Crew');
    await user.click(within(dialog).getByRole('button', { name: 'Create team & assign work' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expectAbsent(screen.queryByRole('dialog', { name: 'New team' }));
    expect(screen.getByTestId('create-state').dataset.assigned).toBe(NEW_TEAM);
    expect(screen.getByTestId('create-state').dataset.page).toBe('');
  }, 25000);
});
