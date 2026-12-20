import { describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { directoryRoutes } from '../../../modules/contacts/__tests__/directoryHarness';
import { ProfileCardHost } from '../ProfileCardHost';
import { useProfileCardStore } from '../profileCardStore';

const UNKNOWN_USER = '0193b2c4-0000-7000-8000-00000000dead';
const PERSON = '0193b2c4-0000-7000-8000-00000000beef';

const HOURS = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

// Working hours are included so the hours strip would render if the card drew it with a fallback
// clock; asserting its absence proves the strip only ever uses the stored zone.
function directoryWith(timeZone: string | null, workingHours: unknown = HOURS) {
  return {
    'GET /v1/contacts/directory?limit=200': () =>
      Response.json({
        data: [
          {
            id: PERSON,
            displayName: 'Bad Zone Person',
            email: 'badzone@rantai.test',
            jobTitle: '',
            role: 'member',
            teamIds: [],
            departmentId: null,
            managerId: null,
            timeZone,
            workingHours,
          },
        ],
        nextCursor: null,
      }),
  };
}

function mountProfileCard(extra: Record<string, unknown>) {
  const { runtime } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json({ ...ME, capabilities: ['contacts'] }),
      'GET /v1/departments?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...directoryWith(null),
      ...extra,
    },
    { migrated: ['contacts'] }
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
        <ProfileCardHost />
      </SessionGate>
    </QueryClientProvider>
  );
  act(() => useProfileCardStore.getState().open(PERSON));
}

function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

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
    expectAbsent(screen.queryByText(/Loading profile/));
    act(() => useProfileCardStore.getState().close());
  });
});

describe('ProfileCard with a stored time zone the browser cannot use', () => {
  it('names the zone actually used instead of hiding the local time, with no hours strip', async () => {
    mountProfileCard(directoryWith('WIB (GMT+7)'));
    expect(
      await screen.findByText(
        `Time zone not set or not recognized. Showing this browser's zone (${browserZone()}).`,
        {},
        { timeout: 4000 }
      )
    ).toBeTruthy();
    expectAbsent(screen.queryByRole('img'));
    act(() => useProfileCardStore.getState().close());
  });

  it('treats an unset time zone like an unusable one, matching chat', async () => {
    mountProfileCard(directoryWith(null));
    expect(
      await screen.findByText(
        `Time zone not set or not recognized. Showing this browser's zone (${browserZone()}).`,
        {},
        { timeout: 4000 }
      )
    ).toBeTruthy();
    expectAbsent(screen.queryByRole('img'));
    act(() => useProfileCardStore.getState().close());
  });

  it('shows the hours strip and no fallback hint for a usable IANA zone', async () => {
    mountProfileCard(directoryWith('Asia/Jakarta'));
    expect(await screen.findByRole('img', {}, { timeout: 4000 })).toBeTruthy();
    expectAbsent(screen.queryByText(/not set or not recognized/));
    act(() => useProfileCardStore.getState().close());
  });
});
