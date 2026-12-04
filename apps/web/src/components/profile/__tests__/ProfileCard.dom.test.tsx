import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { directoryRoutes } from '../../../modules/contacts/__tests__/directoryHarness';
import { ProfileCardHost } from '../ProfileCardHost';
import { useProfileCardStore } from '../profileCardStore';

const UNKNOWN_USER = '0193b2c4-0000-7000-8000-00000000dead';

describe('ProfileCard for a person missing from the directory', () => {
  it('tells the viewer the person is gone and keeps a close action', async () => {
    const { runtime } = scriptedRuntime(
      { 'GET /v1/auth/me': () => Response.json({ ...ME, capabilities: ['contacts'] }), ...directoryRoutes() },
      { migrated: ['contacts'] }
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
          <ProfileCardHost />
        </SessionGate>
      </QueryClientProvider>
    );

    act(() => useProfileCardStore.getState().open(UNKNOWN_USER));

    expect(await screen.findByText('This person is no longer in the directory.', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    expect(screen.queryByText(/Loading profile/)).toBeNull();
    act(() => useProfileCardStore.getState().close());
  });
});
