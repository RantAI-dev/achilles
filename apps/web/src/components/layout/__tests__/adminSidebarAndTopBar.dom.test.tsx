import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { AdminSidebarSection } from '../AdminSidebarSection';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('AdminSidebarSection gating', () => {
  it('gates Users sidebar item on admin.users', () => {
    const view = render(
      <AccessProvider config={API_ONLY} capabilities={['admin', 'admin.teams']} migrated={['admin', 'admin.teams']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <AdminSidebarSection />
        </AchillesProvider>
      </AccessProvider>
    );
    expect(screen.getByRole('button', { name: /Teams & Spaces/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Users' })).toBeNull();
    view.unmount();

    render(
      <AccessProvider config={API_ONLY} capabilities={['admin', 'admin.users']} migrated={['admin', 'admin.users']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <AdminSidebarSection />
        </AchillesProvider>
      </AccessProvider>
    );
    expect(screen.getByRole('button', { name: 'Users' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Teams & Spaces/ })).toBeNull();
  });
});
