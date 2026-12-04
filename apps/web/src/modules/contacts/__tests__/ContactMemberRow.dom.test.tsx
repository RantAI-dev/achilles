import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { ContactMemberRow, type ContactMemberRowProps } from '../ContactMemberRow';

const ALL = ['contacts', 'contacts.departments', 'chat', 'mail', 'meetings', 'presence', 'calendar'];

const ROW: ContactMemberRowProps = {
  userId: '0193b2c4-0000-7000-8000-00000000a001',
  name: 'Alex Morgan',
  email: 'alex@rantai.test',
  title: 'Product Manager',
  status: 'available',
  scheduleText: 'Mon–Fri · 09:00–18:00',
  managerName: 'Jordan Lee',
  isGuest: false,
  profileCard: true,
};

/** The row inside the providers it needs. Access is backed by the given capabilities, as in the gating tests. */
function renderRow(props: Partial<ContactMemberRowProps> = {}, capabilities: string[] = ALL) {
  const { runtime } = scriptedRuntime({}, { migrated: capabilities });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={capabilities} migrated={capabilities}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <ContactMemberRow {...ROW} {...props} />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

describe('ContactMemberRow', () => {
  it('shows every action, the presence badge, the schedule and the manager when the capabilities are on', () => {
    renderRow();
    for (const name of ['Message', 'New Group Chat', 'Email', 'Meet']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.getByText('Available')).toBeTruthy();
    expect(screen.getByText('Mon–Fri · 09:00–18:00')).toBeTruthy();
    expect(screen.getByText(/Reports to:/).textContent).toContain('Jordan Lee');
  });

  it('hides each action, presence and schedule whose capability is off', () => {
    renderRow({}, ['contacts', 'contacts.departments', 'chat']);
    expect(screen.getByRole('button', { name: 'Message' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Email' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Meet' })).toBeNull();
    expect(screen.queryByText('Available')).toBeNull();
    expect(screen.queryByText('Mon–Fri · 09:00–18:00')).toBeNull();
    expect(screen.getByText(/Reports to:/)).toBeTruthy();
  });

  it('gives a guest no New Group Chat', () => {
    renderRow({ isGuest: true, profileCard: false });
    expect(screen.getByRole('button', { name: 'Message' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Group Chat' })).toBeNull();
  });

  it('keeps the name as a heading in the flat list, and as a profile trigger in the org chart', () => {
    const { unmount } = renderRow({ profileCard: false });
    expect(screen.getByRole('heading', { level: 3, name: 'Alex Morgan' })).toBeTruthy();
    unmount();

    renderRow({ profileCard: true });
    expect(screen.queryByRole('heading', { name: 'Alex Morgan' })).toBeNull();
    const trigger = screen.getByRole('button', { name: /Alex Morgan/ });
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.textContent).not.toContain('Reports to');
  });
});
