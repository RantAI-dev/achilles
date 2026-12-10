import { describe, expect, it } from 'bun:test';
import { screen, within } from '@testing-library/react';
import { PRODUCT_DEPARTMENT_ID, mountDirectory } from './directoryHarness';

// Presence, Email and Meet are read from the migrated list in API mode, so the full action set is
// tested on ContactMemberRow.dom.test.tsx. Here the org chart shows the rows it hands that row.
describe('org chart member rows', () => {
  it('offers Message and New Group Chat on each row when chat is on, with the manager line', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], departmentId: PRODUCT_DEPARTMENT_ID });
    const trigger = await screen.findByRole('button', { name: /Alex Morgan/ });
    const row = trigger.closest('.px-4') as HTMLElement;
    // The row's actions and manager line can render after the trigger, so wait for each one.
    expect(await within(row).findByRole('button', { name: 'Message' })).toBeTruthy();
    expect(await within(row).findByRole('button', { name: 'New Group Chat' })).toBeTruthy();
    expect((await screen.findAllByText(/Reports to:/)).length).toBeGreaterThan(0);
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('keeps the manager line out of the profile trigger name', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], departmentId: PRODUCT_DEPARTMENT_ID });
    await screen.findByRole('button', { name: /Alex Morgan/ });
    const trigger = screen.getByRole('button', { name: /Alex Morgan/ });
    expect(trigger.textContent).not.toContain('Reports to');
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('hides Message and New Group Chat when chat is off', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'], departmentId: PRODUCT_DEPARTMENT_ID });
    await screen.findByRole('button', { name: /Alex Morgan/ });
    expect(screen.queryByRole('button', { name: 'Message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New Group Chat' })).toBeNull();
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.
});
