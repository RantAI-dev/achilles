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

  it('keeps a newer choice when the one before it is refused', async () => {
    const page = await departments();
    const row: { icon?: string; color?: string } = page.data.find((d) => d.id === ENGINEERING_DEPARTMENT_ID)!;
    let refuseFirst = () => {};
    const first = new Promise<void>((resolve) => {
      refuseFirst = resolve;
    });
    let finishSecond = () => {};
    const second = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    let sent = 0;
    const { calls } = mountDirectory({
      capabilities: CAPS,
      departmentId: ENGINEERING_DEPARTMENT_ID,
      routes: {
        [LIST]: () => Response.json(page),
        [PATCH]: async () => {
          sent += 1;
          if (sent === 1) {
            await first;
            return envelope(403, 'permission_denied');
          }
          await second;
          row.color = 'orange';
          return Response.json(row);
        },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: LABEL }));
    const panel = within(await screen.findByRole('dialog', { name: LABEL }));
    const pressed = (name: string) => panel.getByRole('button', { name }).getAttribute('aria-pressed');
    await userEvent.click(panel.getByRole('button', { name: 'Rocket' }));
    await userEvent.click(panel.getByRole('button', { name: 'Orange' }));
    refuseFirst();
    await waitFor(() => expect(pressed('Rocket')).toBe('false'));
    expect(pressed('Orange')).toBe('true');
    finishSecond();
    await waitFor(() => expect(calls.filter((c) => c.key === PATCH).map((c) => c.body)).toEqual([{ icon: 'rocket' }, { color: 'orange' }]));
    await waitFor(() => expect(pressed('Orange')).toBe('true'));
  });

  it('is only a picture for a member', async () => {
    mountDirectory({ capabilities: CAPS, role: 'member', departmentId: ENGINEERING_DEPARTMENT_ID });
    await screen.findByRole('heading', { name: 'Engineering' });
    expectAbsent(screen.queryByRole('button', { name: LABEL }));
  });
});
