import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import { ApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import type { UserProfile } from '../../../types/achilles';
import { MeetingStage } from '../MeetingStage';
import { DEFAULT_STAGE_VIEW } from '../stage/stageLayout';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { parseMeetingSettingsFrame } from '../state/settingsFrame';
import type { MeetingSessionState } from '../state/useMeetingSession';
import {
  ALEX_ID,
  dataSourceForUser,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

const MEETING_ID = 'm-1';
const T1 = '2026-12-09T09:00:00.000Z';
const T2 = '2026-12-09T10:00:00.000Z';

const notFound: Transport = {
  request() {
    return Promise.reject(new ApiError({ status: 404, code: 'not_found', message: 'Not found.' }));
  },
};

function meeting(overrides: Partial<MeetingResponse> = {}): MeetingResponse {
  return {
    id: MEETING_ID,
    kind: 'instant',
    status: 'idle',
    title: 'Standup',
    hostId: 'host-1',
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: null,
    endedAt: null,
    endReason: null,
    createdAt: T1,
    updatedAt: T1,
    ...overrides,
  };
}

function statusFrame(overrides: Record<string, unknown> = {}): unknown {
  return {
    type: 'event',
    event: {
      id: 'ev-status',
      type: 'meeting.status_changed',
      occurredAt: T2,
      tenantId: 'org-1',
      data: {
        meetingId: MEETING_ID,
        status: 'live',
        startedAt: T2,
        endedAt: null,
        endReason: null,
        updatedAt: T2,
        ...overrides,
      },
    },
  };
}

interface Harness {
  qc: QueryClient;
  invalidations: unknown[][];
  receive: (frame: unknown) => Promise<void>;
  stop: () => void;
}

async function setup(seedList: MeetingResponse[], seedDetail = true): Promise<Harness> {
  const qc = new QueryClient();
  qc.setQueryData<MeetingResponse[]>(meetingKeys.list(0), seedList);
  if (seedDetail) {
    qc.setQueryData<MeetingDetail>(meetingKeys.detail(0, MEETING_ID), {
      ...meeting(),
      participants: [],
    });
  }
  const invalidations: unknown[][] = [];
  const originalInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters, options) => {
    invalidations.push(filters?.queryKey ? [...filters.queryKey] : []);
    return originalInvalidate(filters, options);
  };

  const fake = createFakeBrowserWs();
  const runtime = {
    ws: fake.ws,
    router: {
      auth: notFound,
      forFeature: () => notFound,
      external: () => Promise.reject(new Error('no external fetch in this test')),
    },
    setActingUser: () => {},
    resetDemo: () => {},
  } as unknown as RuntimeHandle;

  const socketPromise = fake.connectAndOpen();
  const view = render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <MeetingRosterSync />
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  const socket = await socketPromise;
  invalidations.length = 0;
  return {
    qc,
    invalidations,
    receive: async (frame) => {
      socket.receive(frame);
      await tick();
    },
    stop: () => {
      view.unmount();
      fake.ws.disconnect();
    },
  };
}

const IDLE_SESSION: MeetingSessionState = {
  phase: 'idle',
  session: null,
  snapshot: null,
  errorMessage: null,
  join: async () => {},
  leave: async () => {},
  resetPhase: () => {},
};

/** The open meeting page's stage, fed from the cached detail the frame patches. */
function EndedStageProbe() {
  const detail = useQuery<MeetingDetail>({
    queryKey: meetingKeys.detail(0, MEETING_ID),
    queryFn: () => Promise.reject(new Error('seeded cache only')),
  }).data;
  if (!detail) return null;
  return (
    <MeetingStage
      meeting={detail}
      sessionState={IDLE_SESSION}
      canViewLinkedAsset={false}
      onOpenAsset={() => {}}
      getUserById={(id) => ({ id, name: id, role: 'Member' }) as unknown as UserProfile}
      view={DEFAULT_STAGE_VIEW}
      onViewChange={() => {}}
    />
  );
}

/** Like `setup`, plus the real sidebar row and stage rendered from the same cache. */
async function setupRendered(): Promise<Harness> {
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  qc.setQueryData<MeetingResponse[]>(meetingKeys.list(0), [meeting()]);
  qc.setQueryData<MeetingDetail>(meetingKeys.detail(0, MEETING_ID), {
    ...meeting(),
    participants: [],
  });
  const invalidations: unknown[][] = [];
  const originalInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters, options) => {
    invalidations.push(filters?.queryKey ? [...filters.queryKey] : []);
    return originalInvalidate(filters, options);
  };

  const fake = createFakeBrowserWs();
  const runtime = {
    ws: fake.ws,
    router: {
      auth: notFound,
      forFeature: () => notFound,
      external: () => Promise.reject(new Error('no external fetch in this test')),
    },
    setActingUser: () => {},
    resetDemo: () => {},
  } as unknown as RuntimeHandle;

  const socketPromise = fake.connectAndOpen();
  const view = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
              <MeetingRosterSync />
              <MeetingsSidebarSection />
              <EndedStageProbe />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  const socket = await socketPromise;
  invalidations.length = 0;
  return {
    qc,
    invalidations,
    receive: async (frame) => {
      socket.receive(frame);
      await tick();
    },
    stop: () => {
      view.unmount();
      fake.ws.disconnect();
    },
  };
}

describe('meeting status sync (meeting.status_changed)', () => {
  it('patches the cached list item and detail from the frame, then invalidates both keys', async () => {
    const h = await setup([meeting()]);
    try {
      await act(async () => {
        await h.receive(statusFrame());
      });
      const list = h.qc.getQueryData<MeetingResponse[]>(meetingKeys.list(0))!;
      expect(list[0]).toMatchObject({ status: 'live', startedAt: T2, endedAt: null, endReason: null, updatedAt: T2 });
      const detail = h.qc.getQueryData<MeetingDetail>(meetingKeys.detail(0, MEETING_ID))!;
      expect(detail).toMatchObject({ status: 'live', startedAt: T2 });
      expect(h.invalidations).toEqual([
        [...meetingKeys.list(0)],
        [...meetingKeys.detail(0, MEETING_ID)],
      ]);
    } finally {
      h.stop();
    }
  });

  it('a frame for a meeting missing from the cached list only invalidates the list', async () => {
    const h = await setup([meeting({ id: 'm-other' })], false);
    try {
      await act(async () => {
        await h.receive(statusFrame());
      });
      expect(h.qc.getQueryData<MeetingResponse[]>(meetingKeys.list(0))![0].status).toBe('idle');
      expect(h.invalidations).toEqual([[...meetingKeys.list(0)]]);
    } finally {
      h.stop();
    }
  });

  it('an older frame does not patch, but still invalidates', async () => {
    const h = await setup([meeting()]);
    try {
      await act(async () => {
        await h.receive(statusFrame({ updatedAt: '2026-12-09T08:00:00.000Z' }));
      });
      expect(h.qc.getQueryData<MeetingResponse[]>(meetingKeys.list(0))![0]).toMatchObject({ status: 'idle', updatedAt: T1 });
      expect(h.invalidations).toEqual([
        [...meetingKeys.list(0)],
        [...meetingKeys.detail(0, MEETING_ID)],
      ]);
    } finally {
      h.stop();
    }
  });

  it('an event_cancelled frame moves the list row and the ended view to Ended · Event cancelled', async () => {
    setupMeetingPageEnvironment();
    const h = await setupRendered();
    try {
      // The sidebar row starts on the seeded idle badge; the ended label is nowhere yet.
      expect(await screen.findByText('Not started')).toBeTruthy();
      expectAbsent(screen.queryByText('Ended · Event cancelled'));

      await act(async () => {
        await h.receive(
          statusFrame({ status: 'ended', startedAt: null, endedAt: T2, endReason: 'event_cancelled' })
        );
      });

      // No reload: the row badge and the ended view's label both follow the frame.
      expect(await screen.findAllByText('Ended · Event cancelled')).toHaveLength(2);
      const list = h.qc.getQueryData<MeetingResponse[]>(meetingKeys.list(0))!;
      expect(list[0]).toMatchObject({ status: 'ended', startedAt: null, endedAt: T2, endReason: 'event_cancelled' });
      const detail = h.qc.getQueryData<MeetingDetail>(meetingKeys.detail(0, MEETING_ID))!;
      expect(detail).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    } finally {
      h.stop();
      await teardownMeetingPageEnvironment();
    }
  });

  it('a socket resync invalidates the list and every meeting detail', async () => {
    const h = await setup([meeting()]);
    try {
      await act(async () => {
        await h.receive({ type: 'resync' });
      });
      expect(h.invalidations).toEqual([[...meetingKeys.all(0)]]);
    } finally {
      h.stop();
    }
  });

  it('meeting.settings_changed patches isChatEnabled in cached list and detail before any refetch', async () => {
    const h = await setup([meeting()]);
    const setDataOrder: string[] = [];
    const origSetQueryData = h.qc.setQueryData.bind(h.qc);
    const origInvalidate = h.qc.invalidateQueries.bind(h.qc);
    h.qc.setQueryData = ((key: unknown, updater: unknown, opts: unknown) => {
      setDataOrder.push(`set:${JSON.stringify(key)}`);
      return origSetQueryData(key as never, updater as never, opts as never);
    }) as typeof h.qc.setQueryData;
    h.qc.invalidateQueries = ((filters: { queryKey?: unknown[] }, opts: unknown) => {
      setDataOrder.push(`inv:${JSON.stringify(filters?.queryKey)}`);
      return origInvalidate(filters as never, opts as never);
    }) as typeof h.qc.invalidateQueries;

    try {
      await act(async () => {
        await h.receive({
          type: 'event',
          event: {
            id: 'ev-settings',
            type: 'meeting.settings_changed',
            occurredAt: T2,
            tenantId: 'org-1',
            data: { meetingId: MEETING_ID, isChatEnabled: false },
          },
        });
      });

      expect(h.qc.getQueryData<MeetingResponse[]>(meetingKeys.list(0))![0].isChatEnabled).toBe(false);
      expect(h.qc.getQueryData<MeetingDetail>(meetingKeys.detail(0, MEETING_ID))!.isChatEnabled).toBe(
        false
      );
      expect(setDataOrder).toEqual([
        `set:${JSON.stringify(meetingKeys.list(0))}`,
        `set:${JSON.stringify(meetingKeys.detail(0, MEETING_ID))}`,
        `inv:${JSON.stringify(meetingKeys.list(0))}`,
        `inv:${JSON.stringify(meetingKeys.detail(0, MEETING_ID))}`,
      ]);
    } finally {
      h.stop();
    }
  });

  it('ready invalidates idle meeting queries and does not start a second load for a query still fetching', async () => {
    const qc = new QueryClient();
    let fetchCount = 0;
    let releaseFetch!: (data: MeetingResponse[]) => void;
    const fake = createFakeBrowserWs();
    const slowTransport: Transport = {
      request() {
        fetchCount += 1;
        return new Promise((resolve) => {
          releaseFetch = resolve as (data: MeetingResponse[]) => void;
        });
      },
    };
    const runtime = {
      ws: fake.ws,
      router: {
        auth: slowTransport,
        forFeature: () => slowTransport,
        external: () => Promise.reject(new Error('no external fetch in this test')),
      },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    function ActiveListProbe() {
      useQuery<MeetingResponse[]>(
        {
          queryKey: meetingKeys.list(0),
          queryFn: () => slowTransport.request<MeetingResponse[]>({ method: 'GET', path: '/v1/meetings' }),
        },
        qc
      );
      return null;
    }

    const socketPromise = fake.connectAndOpen();
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <MeetingRosterSync />
            <ActiveListProbe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    const socket = await socketPromise;

    try {
      expect(fetchCount).toBe(1);
      // First ready while the initial query is still fetching must NOT cancel/restart a second load.
      await act(async () => {
        socket.receive({ type: 'ready' });
        await tick();
      });
      expect(fetchCount).toBe(1);

      // Once settled, a subsequent ready (reconnect) refetches.
      await act(async () => {
        releaseFetch([meeting()]);
        await tick();
      });
      await act(async () => {
        socket.receive({ type: 'ready' });
        await tick();
      });
      expect(fetchCount).toBe(2);
    } finally {
      view.unmount();
      fake.ws.disconnect();
    }
  });

  it('parseMeetingSettingsFrame parses valid frames and returns null for others', () => {
    expect(
      parseMeetingSettingsFrame({
        type: 'event',
        event: {
          id: 'e-1',
          type: 'meeting.settings_changed',
          data: { meetingId: MEETING_ID, isChatEnabled: false },
        },
      })
    ).toEqual({ meetingId: MEETING_ID, isChatEnabled: false });
    expect(parseMeetingSettingsFrame({ type: 'ready' })).toBeNull();
    expect(
      parseMeetingSettingsFrame({
        type: 'event',
        event: { id: 'e-1', type: 'meeting.settings_changed', data: { meetingId: MEETING_ID } },
      })
    ).toBeNull();
  });
});
