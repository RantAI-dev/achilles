import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import { ApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { MeetingRosterSync } from '../state/MeetingRosterSync';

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
});
