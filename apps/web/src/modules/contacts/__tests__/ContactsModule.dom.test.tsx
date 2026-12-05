import { describe, expect, it } from 'bun:test';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ENGINEERING_DEPARTMENT_ID, PRODUCT_DEPARTMENT_ID, mountDirectory } from './directoryHarness';

describe('ContactsModule org chart', () => {
  it('lists only the direct members of the selected department', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'], departmentId: PRODUCT_DEPARTMENT_ID });

    expect(await screen.findByRole('button', { name: /Alex Morgan/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Jordan Lee/ })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /Engineering.*(people|person)/ }));

    expect(await screen.findByRole('button', { name: /Jordan Lee/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Alex Morgan/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Engineering.*(people|person)/, pressed: true })).toBeTruthy();
  });

  it('marks the selected department from the contacts store, not the shell', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'], departmentId: ENGINEERING_DEPARTMENT_ID });
    expect(await screen.findByRole('button', { name: /Jordan Lee/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Engineering.*(people|person)/, pressed: true })).toBeTruthy();
  });
});
