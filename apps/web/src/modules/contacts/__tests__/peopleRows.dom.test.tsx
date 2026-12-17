import { describe, expect, it } from 'bun:test';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PRODUCT_DEPARTMENT_ID, mountDirectory } from './directoryHarness';

describe('people rows and the profile panel', () => {
  it('offers Message on each row and New group chat in the header when chat is on', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    expect(await screen.findByRole('button', { name: 'Message Jordan Lee' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /New group chat/ })).toBeTruthy();
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('hides Message and New group chat when chat is off', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'] });
    await screen.findByText('Jordan Lee');
    expect(screen.queryByRole('button', { name: 'Message Jordan Lee' })).toBeNull();
    expect(screen.queryByRole('button', { name: /New group chat/ })).toBeNull();
  }, 15000);

  it('opens the profile beside the list, moves to a linked person, and closes on Esc', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], departmentId: PRODUCT_DEPARTMENT_ID });
    await userEvent.click(await screen.findByRole('button', { name: /Alex Morgan/, pressed: false }));
    const panel = await screen.findByRole('complementary', { name: 'Alex Morgan profile' });
    expect(within(panel).getByRole('button', { name: 'Message' })).toBeTruthy();

    // Alex reports to Chris Walker, who is not in this department; his profile still opens.
    await userEvent.click(within(within(panel).getByText('Reports to').closest('section')!).getByRole('button', { name: /Chris Walker/ }));
    expect(await screen.findByRole('complementary', { name: 'Chris Walker profile' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: /profile$/ })).toBeNull();
  }, 15000);
});
