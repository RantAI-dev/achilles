import { describe, expect, it } from 'bun:test';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { ENGINEERING_DEPARTMENT_ID, PRODUCT_DEPARTMENT_ID, mountDirectory } from './directoryHarness';

describe('people rows and the profile panel', () => {
  it('offers Message on each row and New group chat in the header when chat is on', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    expect(await screen.findByRole('button', { name: 'Message Jordan Lee' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /New group chat/ })).toBeTruthy();
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('hides Message and New group chat when chat is off', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'] });
    await screen.findByText('Jordan Lee');
    expectAbsent(screen.queryByRole('button', { name: 'Message Jordan Lee' }));
    expectAbsent(screen.queryByRole('button', { name: /New group chat/ }));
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
    expectAbsent(screen.queryByRole('complementary', { name: /profile$/ }));
  }, 15000);

  it('keeps the department of a person opened from Reports to', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], departmentId: PRODUCT_DEPARTMENT_ID });
    await userEvent.click(await screen.findByRole('button', { name: /Alex Morgan/, pressed: false }));
    const panel = await screen.findByRole('complementary', { name: 'Alex Morgan profile' });
    await userEvent.click(within(within(panel).getByText('Reports to').closest('section')!).getByRole('button', { name: /Chris Walker/ }));
    const next = await screen.findByRole('complementary', { name: 'Chris Walker profile' });
    expect(within(next).getByText('Operations')).toBeTruthy();
  }, 15000);

  it('moves focus into the profile, keeps it there on a linked person, and gives it back on Esc', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], departmentId: PRODUCT_DEPARTMENT_ID });
    const row = await screen.findByRole('button', { name: /Alex Morgan/, pressed: false });
    await userEvent.click(row);
    const panel = await screen.findByRole('complementary', { name: 'Alex Morgan profile' });
    expect(document.activeElement).toBe(panel);

    await userEvent.click(within(within(panel).getByText('Reports to').closest('section')!).getByRole('button', { name: /Chris Walker/ }));
    const next = await screen.findByRole('complementary', { name: 'Chris Walker profile' });
    await tick(20);
    expect(document.activeElement).toBe(next);

    fireEvent.keyDown(window, { key: 'Escape' });
    await tick(20);
    expectAbsent(screen.queryByRole('complementary', { name: /profile$/ }));
    expect(document.activeElement).toBe(row);
  }, 15000);

  it('covers the list from the right below the lg breakpoint instead of pushing it', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    await userEvent.click(await screen.findByRole('button', { name: /Alex Morgan/, pressed: false }));
    const panel = await screen.findByRole('complementary', { name: 'Alex Morgan profile' });
    expect(panel.className).toContain('max-lg:absolute');
    expect(panel.className).toContain('max-lg:right-0');
    expect(panel.className).toContain('max-lg:shadow-');
  }, 15000);

  it('does not flash an empty Everyone list while the user groups load', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments', 'contacts.groups'],
      tab: 'groups',
      routes: { 'GET /v1/user-groups?limit=200': () => new Promise<Response>(() => {}) },
    });
    await tick(300);
    expectAbsent(screen.queryByText('No contacts yet.'));
    expect(screen.getByRole('heading', { level: 1, name: 'Groups' })).toBeTruthy();
    expect(screen.getByText('Loading people')).toBeTruthy();
  }, 15000);

  it('shows local times only in a list that spans time zones, and only with the calendar', async () => {
    const capabilities = ['contacts', 'contacts.departments', 'calendar'];
    const all = mountDirectory({ capabilities });
    await screen.findByText('Hannah Brooks');
    expect(screen.getByText('Local time')).toBeTruthy();
    all.view.unmount();

    // Jordan and David share a zone, so the same time on both rows would say nothing.
    const one = mountDirectory({ capabilities, departmentId: ENGINEERING_DEPARTMENT_ID });
    await screen.findByText('David Kim');
    expectAbsent(screen.queryByText('Hannah Brooks'));
    expectAbsent(screen.queryByText('Local time'));
    one.view.unmount();

    mountDirectory({ capabilities: ['contacts', 'contacts.departments'] });
    await screen.findByText('Hannah Brooks');
    expectAbsent(screen.queryByText('Local time'));
  }, 15000);
});
