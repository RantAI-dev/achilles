import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime } from '../../../../auth/__tests__/fakeServer';
import { ProjectScopeMenu } from '../../../../components/layout/ProjectScopeMenu';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useServerNavigation } from '../navigation';
import { TasksSidebarSection } from '../../TasksSidebarSection';

function Focus() {
  return <output data-testid="focus">{useServerNavigation().focusKey ?? 'all'}</output>;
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
