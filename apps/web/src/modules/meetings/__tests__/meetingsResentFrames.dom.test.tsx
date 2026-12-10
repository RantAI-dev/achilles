import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../api/AccessProvider';
import { ApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { MeetingRosterSync } from '../state/MeetingRosterSync';

const MEETING_ID = 'm-1';
const AT = '2026-12-09T10:00:00.000Z';

const notFound: Transport = {
  request() {
    return Promise.reject(new ApiError({ status: 404, code: 'not_found', message: 'Not found.' }));
  },
};

interface Harness {
  invalidations: unknown[][];
  receive: (frame: unknown) => Promise<void>;
  stop: () => void;
}

async function setup(): Promise<Harness> {
  const qc = new QueryClient();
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

const ROSTER_FRAME = {
  type: 'event',
  event: {
    id: 'ev-resent',
    type: 'meeting.roster_changed',
    occurredAt: AT,
    tenantId: 'org-1',
    data: { meetingId: MEETING_ID },
  },
};

/** Runs the roster frame through the real socket and MeetingRosterSync, `times` times. */
async function runOnce(times: number): Promise<unknown[][]> {
  const h = await setup();
  try {
    // The resend arrives after the first delivery finished — the crash-and-reconnect shape.
    for (let i = 0; i < times; i++) {
      await act(async () => {
        await h.receive(ROSTER_FRAME);
      });
    }
    return [...h.invalidations];
  } finally {
    h.stop();
  }
}

describe('meeting resent frames (same event.id twice changes nothing)', () => {
  it('meeting.roster_changed: sent twice has the same effect as sent once', async () => {
    const once = await runOnce(1);
    const twice = await runOnce(2);
    expect(twice).toEqual(once);
    expect(twice).toEqual([
      [...meetingKeys.detail(0, MEETING_ID)],
      [...meetingKeys.list(0)],
    ]);
  });
});
