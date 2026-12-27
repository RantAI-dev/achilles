import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime } from '../../../../auth/__tests__/fakeServer';
import { ProjectScopeMenu } from '../../../../components/layout/ProjectScopeMenu';
import { CommandPalette } from '../../../../components/overlays/CommandPalette';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { WorkspaceModule } from '../../../workspace/WorkspaceModule';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useServerNavigation } from '../navigation';
import { TasksSidebarSection } from '../../TasksSidebarSection';

function Focus() {
  const { focusKey } = useServerNavigation();
  const { activeProjectScope } = useAchilles();
  return (
    <>
      <output data-testid="focus">{focusKey ?? 'all'}</output>
      <output data-testid="scope">{activeProjectScope ?? 'none'}</output>
    </>
  );
}

afterEach(() => resetAllStores());

it('uses live options only and scopes the team list to the selected product or project until reset', async () => {
  window.history.replaceState(null, '', '/tasks?view=all');
  const empty = () => Response.json({ data: [], nextCursor: null });
  const { runtime, calls } = scriptedRuntime({
    'GET /v1/products': () => Response.json({ data: [], nextCursor: 'next' }),
    'GET /v1/products?cursor=next': () => Response.json({ data: [{ id: 'a', name: 'Live Product' }] }),
    'GET /v1/projects': () => Response.json({ data: [{ id: 'b', name: 'Live Project', key: 'B' }] }),
    'GET /v1/work-teams?mine=true': empty,
    'GET /v1/work-teams?mine=true&productId=a': empty,
    'GET /v1/work-teams?mine=true&projectId=b': empty,
  }, { migrated: ['tasks', 'approvals'] });
  runtime.setCapabilities(['tasks', 'approvals']);
  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider config={API_ONLY} capabilities={['tasks', 'approvals']} migrated={['tasks', 'approvals']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider><ProjectScopeMenu /><TasksSidebarSection /><Focus /></TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);
  expect(screen.queryAllByRole('button', { name: 'Requests' }).length).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
  const product = await screen.findByRole('button', { name: 'Focus on Live Product' });
  expectAbsent(screen.queryByRole('button', { name: 'Focus on Q4 Launch' }));
  fireEvent.click(product);
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('product:a'));
  expect(window.location.search).toBe('?view=all');
  fireEvent.click(screen.getByRole('button', { name: 'Live Product' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Focus on Live Project' }));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('project:b'));
  expect(calls.map(call => call.key)).toContain('GET /v1/work-teams?mine=true&productId=a');
  expect(calls.map(call => call.key)).toContain('GET /v1/work-teams?mine=true&projectId=b');
  act(() => resetAllStores());
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('all'));
}, 20000);

it('creates a product or project from the picker on the server', async () => {
  window.history.replaceState(null, '', '/tasks?view=all');
  const empty = () => Response.json({ data: [], nextCursor: null });
  const { runtime, calls } = scriptedRuntime({
    'GET /v1/products': empty,
    'GET /v1/projects': empty,
    'POST /v1/products': () => Response.json({ id: 'p1', name: 'Atlas' }, { status: 201 }),
  }, { migrated: ['tasks', 'approvals'] });
  runtime.setCapabilities(['tasks', 'approvals']);
  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider config={API_ONLY} capabilities={['tasks', 'approvals']} migrated={['tasks', 'approvals']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider><ProjectScopeMenu /></TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }));
  await screen.findByRole('dialog', { name: 'New project' });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New project' })));

  fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
  fireEvent.click(await screen.findByRole('button', { name: 'New product' }));
  const dialog = await screen.findByRole('dialog', { name: 'New product' });
  fireEvent.change(within(dialog).getByLabelText('Product name'), { target: { value: 'Atlas' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create product' }));
  await waitFor(() => expect(window.location.search).toContain('product=p1'));
  expect(calls.map(call => call.key)).toContain('POST /v1/products');
}, 20000);

it('syncs activeProjectScope, keeps menu titles truthful and opens server project settings for managers', async () => {
  window.history.replaceState(null, '', '/tasks?view=all');
  const snap = seedWorkspaceDataSource.loadInitialSnapshot();
  const matched = snap.projects.find((p) => p.status !== 'archived')!;
  const me = snap.users.find((u) => u.id === snap.defaultUserId)!;
  const empty = () => Response.json({ data: [], nextCursor: null });
  const { runtime } = scriptedRuntime({
    'GET /v1/products': () => Response.json({ data: [{ id: 'prod-1', name: 'Core Suite', isArchived: false }], nextCursor: null }),
    'GET /v1/projects': () => Response.json({
      data: [
        {
          id: matched.id,
          name: matched.name,
          key: matched.key,
          color: matched.color,
          visibility: 'company',
          state: 'active',
          leadId: me.id,
          memberIds: [me.id],
        },
        {
          id: 'srv-only-proj',
          name: 'Server Only',
          key: 'SRV',
          color: '#2563eb',
          visibility: 'private',
          state: 'active',
          leadId: 'other-lead',
          memberIds: [],
        },
      ],
      nextCursor: null,
    }),
    'GET /v1/work-teams?mine=true': empty,
  }, { migrated: ['tasks', 'approvals'] });
  runtime.setCapabilities(['tasks', 'approvals']);
  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider config={API_ONLY} capabilities={['tasks', 'approvals']} migrated={['tasks', 'approvals']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider><ProjectScopeMenu /><Focus /></TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);

  const trigger = screen.getByRole('button', { name: 'All products & projects' });
  expect(trigger.getAttribute('title')).toBe('Filter Work by product or project');

  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('button', { name: `Focus on ${matched.name}` }));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe(`project:${matched.id}`));
  expect(screen.getByTestId('scope').textContent).toBe(matched.id);
  expect(screen.getByRole('button', { name: matched.name }).getAttribute('title')).toBe(
    `Focused on ${matched.name} (filters Work) — click to switch`,
  );

  // Switching to a product clears activeProjectScope so the earlier project never keeps filtering.
  fireEvent.click(screen.getByRole('button', { name: matched.name }));
  fireEvent.click(await screen.findByRole('button', { name: 'Focus on Core Suite' }));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('product:prod-1'));
  expect(screen.getByTestId('scope').textContent).toBe('none');
  expect(screen.getByRole('button', { name: 'Core Suite' }).getAttribute('title')).not.toMatch(/Workspace|Copilot|Search/);

  // Re-scope to matched, then switch to server-only project: clears stale activeProjectScope.
  fireEvent.click(screen.getByRole('button', { name: 'Core Suite' }));
  fireEvent.click(await screen.findByRole('button', { name: `Focus on ${matched.name}` }));
  await waitFor(() => expect(screen.getByTestId('scope').textContent).toBe(matched.id));
  fireEvent.click(screen.getByRole('button', { name: matched.name }));
  expect(await screen.findByRole('button', { name: `Edit ${matched.name}` })).toBeTruthy();
  expectAbsent(screen.queryByRole('button', { name: 'Edit Server Only' }));
  fireEvent.click(screen.getByRole('button', { name: 'Focus on Server Only' }));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('project:srv-only-proj'));
  expect(screen.getByTestId('scope').textContent).toBe('none');

  // Edit project navigates to the server project settings tab.
  fireEvent.click(screen.getByRole('button', { name: 'Server Only' }));
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${matched.name}` }));
  await waitFor(() => expect(window.location.search).toContain(`project=${matched.id}`));
  expect(window.location.search).toContain('tab=settings');
}, 20000);

it('clears both server focus and activeProjectScope on switchCurrentUser and keeps CommandPalette and WorkspaceModule in step', async () => {
  window.history.replaceState(null, '', '/tasks?view=all');
  const snap = seedWorkspaceDataSource.loadInitialSnapshot();
  const matched = snap.projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
  const otherUser = snap.users.find((u) => u.id !== snap.defaultUserId && u.orgRole === 'member')!;
  const empty = () => Response.json({ data: [], nextCursor: null });
  const { runtime } = scriptedRuntime({
    'GET /v1/products': empty,
    'GET /v1/projects': () => Response.json({
      data: [{
        id: matched.id,
        name: matched.name,
        key: matched.key,
        color: matched.color,
        visibility: 'company',
        state: 'active',
        leadId: snap.defaultUserId,
        memberIds: [snap.defaultUserId],
      }],
      nextCursor: null,
    }),
    'GET /v1/workspace/spaces?limit=100': empty,
    'GET /v1/workspace/assets?view=starred&limit=50&sort=-updatedAt': empty,
  }, { migrated: ['tasks', 'workspace'] });
  runtime.setCapabilities(['tasks', 'workspace']);

  let app!: ReturnType<typeof useAchilles>;
  function Controls() {
    app = useAchilles();
    return null;
  }

  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider
      config={{ mode: 'api', hybrid: true }}
      capabilities={['tasks', 'workspace']}
      migrated={['tasks', 'workspace']}
    >
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <Controls />
          <ProjectScopeMenu />
          <CommandPalette />
          <WorkspaceModule />
          <Focus />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);

  // A3: CommandPalette sets project scope -> updates BOTH server focus and activeProjectScope.
  act(() => {
    app.setDriveSection('starred');
    app.setSearchOpen(true);
  });
  const projectOption = await screen.findByText(matched.name, { selector: 'p' });
  fireEvent.click(projectOption);
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe(`project:${matched.id}`));
  expect(screen.getByTestId('scope').textContent).toBe(matched.id);

  // A3: WorkspaceModule "Clear project filter" clears BOTH server focus and activeProjectScope.
  const clearFilter = await screen.findByRole('button', { name: 'Clear project filter' });
  fireEvent.click(clearFilter);
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('all'));
  expect(screen.getByTestId('scope').textContent).toBe('none');

  // A3: CommandPalette "Clear project scope" clears BOTH server focus and activeProjectScope.
  act(() => app.setSearchOpen(true));
  fireEvent.click(await screen.findByText(matched.name, { selector: 'p' }));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe(`project:${matched.id}`));
  act(() => app.setSearchOpen(true));
  fireEvent.click(await screen.findByText('Clear project scope (All Projects)'));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('all'));
  expect(screen.getByTestId('scope').textContent).toBe('none');

  // A1: switchCurrentUser clears BOTH server focus and activeProjectScope even if next user can view the project.
  act(() => app.setSearchOpen(true));
  fireEvent.click(await screen.findByText(matched.name, { selector: 'p' }));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe(`project:${matched.id}`));
  expect(screen.getByTestId('scope').textContent).toBe(matched.id);
  act(() => app.switchCurrentUser(otherUser.id));
  await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('all'));
  expect(screen.getByTestId('scope').textContent).toBe('none');
}, 25000);
