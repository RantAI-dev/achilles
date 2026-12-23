import { afterEach, describe, expect, it } from 'bun:test';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { envelope } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { useContactsStore } from '../contactsStore';
import { directoryRoutes, ENGINEERING_DEPARTMENT_ID, mountDirectory } from './directoryHarness';

const CAPS = ['contacts', 'contacts.departments', 'contacts.groups', 'admin.departments'];
const PATCH = `PATCH /v1/departments/${ENGINEERING_DEPARTMENT_ID}`;
const LIST = 'GET /v1/departments?limit=200';
const LABEL = 'Change the icon of Engineering';

afterEach(() => useContactsStore.setState({ selectedDepartmentId: null, chartOpen: false }));

async function departments() {
  const res = await directoryRoutes()[LIST]!({} as never);
  return (await (res as Response).json()) as { data: { id: string; icon?: string }[]; nextCursor: null };
}

describe('the icon in the Contacts header', () => {
  it('saves what an owner picks, sending only that', async () => {
    const page = await departments();
    const row = page.data.find((d) => d.id === ENGINEERING_DEPARTMENT_ID)!;
    const { calls } = mountDirectory({
      capabilities: CAPS,
      departmentId: ENGINEERING_DEPARTMENT_ID,
      routes: {
        [LIST]: () => Response.json(page),
        [PATCH]: () => {
          row.icon = 'rocket';
          return Response.json(row);
        },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: LABEL }));
    const panel = within(await screen.findByRole('dialog', { name: LABEL }));
    await userEvent.click(panel.getByRole('button', { name: 'Rocket' }));
    await waitFor(() => expect(calls.find((c) => c.key === PATCH)?.body).toEqual({ icon: 'rocket' }));
    await waitFor(() => expect(panel.getByRole('button', { name: 'Rocket' }).getAttribute('aria-pressed')).toBe('true'));
  });

  it('goes back to the stored icon when the server refuses', async () => {
    mountDirectory({
      capabilities: CAPS,
      departmentId: ENGINEERING_DEPARTMENT_ID,
      routes: { [PATCH]: () => envelope(403, 'permission_denied') },
    });
    await userEvent.click(await screen.findByRole('button', { name: LABEL }));
    const panel = within(await screen.findByRole('dialog', { name: LABEL }));
    await userEvent.click(panel.getByRole('button', { name: 'Rocket' }));
    await waitFor(() => expect(panel.getByRole('button', { name: 'Rocket' }).getAttribute('aria-pressed')).toBe('false'));
  });

  it('is only a picture for a member', async () => {
    mountDirectory({ capabilities: CAPS, role: 'member', departmentId: ENGINEERING_DEPARTMENT_ID });
    await screen.findByRole('heading', { name: 'Engineering' });
    expectAbsent(screen.queryByRole('button', { name: LABEL }));
  });
});
