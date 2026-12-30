import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ServerContexts } from '../index';
import { GUEST, mountServerContexts, ok, OWNER } from './harness';

afterEach(() => {
  window.history.replaceState(null, '', '/tasks');
});

const project = {
  id: 'prj-1', key: 'ALP', name: 'Apollo', description: '', color: '#2563eb', visibility: 'private',
  leadId: OWNER.id, ownerTeamId: null, memberIds: [OWNER.id, GUEST.id], state: 'active', targetOn: null, version: 1,
};

const choicesOf = (label: string) =>
  within(screen.getByLabelText(label)).queryAllByRole('option').map((option) => option.textContent);

it('offers a guest as a project member only, and says what the guest will see', async () => {
  let created: { memberIds?: string[] } | undefined;
  mountServerContexts(<ServerContexts view="portfolio" open={() => {}} />, {
    routes: {
      'GET /v1/products': () => ok({ data: [], nextCursor: null }),
      'GET /v1/projects': () => ok({ data: [], nextCursor: null }),
      'POST /v1/projects': (body) => {
        created = body as { memberIds?: string[] };
        return ok({ ...project, ...(body as object) }, 201);
      },
    },
  });
  await waitFor(() => expect((screen.getAllByRole('button', { name: 'New project' })[0] as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getAllByRole('button', { name: 'New project' })[0]!);
  const guest = await screen.findByRole('checkbox', { name: 'Gus Guest, guest' });
  expectAbsent(screen.queryByText(/A guest/));
  fireEvent.click(guest);
  expect(screen.getByText(/A guest cannot see a company project/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Visibility'), { target: { value: 'private' } });
  expect(screen.getByText('A guest member will see this project and its work.')).toBeTruthy();
  expect(choicesOf('Project lead').some((name) => name?.includes(GUEST.name))).toBe(false);

  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Outside review' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
  await waitFor(() => expect(created?.memberIds).toContain(GUEST.id));
});

it('keeps a guest member through a settings save', async () => {
  let changes: Record<string, unknown> | undefined;
  mountServerContexts(<ServerContexts view="settings" project={project} open={() => {}} />, {
    routes: {
      'GET /v1/projects/prj-1/product-links': () => ok({ data: [], nextCursor: null }),
      'GET /v1/products': () => ok({ data: [], nextCursor: null }),
      'GET /v1/work-items?projectId=prj-1': () => ok({ data: [], nextCursor: null }),
      'PATCH /v1/projects/prj-1': (body) => {
        changes = (body as { changes: Record<string, unknown> }).changes;
        return ok({ ...project, name: 'Apollo 2', version: 2 });
      },
    },
  });
  const guest = (await screen.findByRole('checkbox', { name: 'Gus Guest, guest' })) as HTMLInputElement;
  expect(guest.checked).toBe(true);
  expectAbsent(screen.queryByText(/not visible in the directory/));
  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Apollo 2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save project' }));
  await waitFor(() => expect(changes).toEqual({ name: 'Apollo 2' }));
});

it('does not offer a guest as product owner or member', async () => {
  mountServerContexts(<ServerContexts view="portfolio" open={() => {}} />, {
    routes: {
      'GET /v1/products': () => ok({ data: [], nextCursor: null }),
      'GET /v1/projects': () => ok({ data: [], nextCursor: null }),
    },
  });
  await waitFor(() => expect((screen.getAllByRole('button', { name: 'New product' })[0] as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getAllByRole('button', { name: 'New product' })[0]!);
  await screen.findByRole('dialog');
  expectAbsent(screen.queryByRole('checkbox', { name: /Gus Guest/ }));
  expectAbsent(screen.queryByRole('option', { name: /Gus Guest/ }));
});
