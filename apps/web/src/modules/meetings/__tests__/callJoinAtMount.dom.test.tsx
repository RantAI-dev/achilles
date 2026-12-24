// The call dock joins as soon as it is on the page. In development React runs every effect of a new component twice.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, useEffect, useRef } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Transport, TransportRequest } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { useMeetingSession } from '../state/useMeetingSession';
import { makeMeeting, MEETING_ID, USER_ID } from './recordingConsentHarness';

afterEach(cleanup);

const CALL = makeMeeting({ kind: 'call' });

function Dock() {
  const { phase, join } = useMeetingSession(CALL, USER_ID);
  const joined = useRef(false);
  useEffect(() => {
    if (joined.current) return;
    joined.current = true;
    void join({ micOn: false, cameraOn: false });
  }, [join]);
  return <span data-testid="phase">{phase}</span>;
}

describe('a call that is joined at mount', () => {
  it('connects once under StrictMode', async () => {
    let connects = 0;
    const snapshot: MediaSessionSnapshot = {
      connection: 'connected', participants: [], reactions: [], mutedByHost: false, disconnectReason: null,
    };
    const session = { getSnapshot: () => snapshot, subscribe: () => () => {}, leave: async () => {} } as Partial<MediaSession> as MediaSession;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        expect(req.path).toBe(`/v1/meetings/${MEETING_ID}/join`);
        return { serverUrl: 'wss://livekit.local', token: 't', identity: USER_ID } as T;
      },
    };
    const runtime = {
      router: { auth: transport, forFeature: () => transport, external: () => async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
      mediaAdapter: () => ({ connect: async () => { connects += 1; return session; } }),
    } as unknown as RuntimeHandle;
    render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <RuntimeProvider runtime={runtime}><Dock /></RuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(connects).toBe(1);
  });
});
