import { describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { directoryRoutes } from '../../../modules/contacts/__tests__/directoryHarness';
import { CallsContext, idleCallsValue, type CallsValue } from '../../../modules/calls/callsContext';
import { ProfileCallButton } from '../../../modules/calls/ProfileCallButton';
import { initialCallState } from '../../../modules/calls/state/callRing';
import { ProfileCard } from '../ProfileCard';
import usersFixture from '../../../demo/fixtures/users.json';

// Jordan Lee is in the directory fixtures; the signed-in user is ME (Ada Lovelace).
const JORDAN_ID = usersFixture[1].id;

function callsValue(available: boolean): CallsValue {
  return {
    ...idleCallsValue,
    available,
    state: { ...initialCallState, ownedCallIds: [], audioOnlyCallIds: [], rejoinRequest: null },
    start: mock(async () => null),
  } as CallsValue;
}

function mount(node: (runtimeGate: Parameters<typeof SessionGate>[0]['runtime']) => React.ReactNode, available: boolean) {
  const { runtime } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json({ ...ME, capabilities: ['contacts', 'chat'] }),
      'GET /v1/departments?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...directoryRoutes(),
    },
    { migrated: ['contacts', 'chat'] }
  );
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
        <CallsContext.Provider value={callsValue(available)}>{node(runtime)}</CallsContext.Provider>
      </SessionGate>
    </QueryClientProvider>
  );
}

describe('Call button on a profile card', () => {
  it('shows for another person when calls are available', async () => {
    mount(() => <ProfileCard userId={JORDAN_ID} onClose={() => {}} />, true);
    expect(await screen.findByRole('button', { name: 'Call' })).toBeTruthy();
  });

  it('is hidden when calls are not available on this door', async () => {
    mount(() => <ProfileCard userId={JORDAN_ID} onClose={() => {}} />, false);
    await screen.findByRole('button', { name: 'Copy email' });
    expectAbsent(screen.queryByRole('button', { name: 'Call' }));
  });

  it('is never offered for your own profile', () => {
    mount(() => <ProfileCallButton userId={ME.user.id} onClose={() => {}} />, true);
    expectAbsent(screen.queryByRole('button', { name: 'Call' }));
  });
});
