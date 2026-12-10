// W3-31: the join error surface. On the demo door without crypto.subtle the user sees the
// HTTPS message; a raw media-adapter failure keeps the generic join message, never internal text.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import { SECURE_CONTEXT_MESSAGE } from '../../../lib/subtleCrypto';
import type { MediaSessionAdapter } from '../../../api/media/mediaSession';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../demo';
import { useMeetingSession } from '../state/useMeetingSession';

const GENERIC_JOIN_MESSAGE = 'Could not join the meeting. Please try again.';

function Probe({ meeting }: { meeting: MeetingDetail }) {
  const state = useMeetingSession(meeting, meeting.participants[0]?.userId ?? '');
  return (
    <div>
      <span data-testid="phase">{state.phase}</span>
      <span data-testid="error">{state.errorMessage ?? ''}</span>
      <button type="button" onClick={() => void state.join()}>
        Join now
      </button>
    </div>
  );
}

async function createRuntimeAndMeeting(overrideAdapter?: () => MediaSessionAdapter): Promise<void> {
  const demo = createDemoRuntime();
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  if (overrideAdapter) runtime.mediaAdapter = overrideAdapter;
  const meeting = await createMeeting(runtime.router.forFeature('meetings'), {
    kind: 'instant',
    title: 'Hook join test',
    participantIds: [],
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <Probe meeting={meeting} />
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe('useMeetingSession join errors', () => {
  it('shows the HTTPS message when the demo door cannot mint a token', async () => {
    const user = userEvent.setup();
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: original.getRandomValues.bind(original) },
      configurable: true,
    });
    try {
      await createRuntimeAndMeeting();
      await user.click(screen.getByRole('button', { name: 'Join now' }));
      await waitFor(() => {
        expect(screen.getByTestId('error').textContent).toContain('HTTPS');
      });
      expect(screen.getByTestId('error').textContent).toBe(SECURE_CONTEXT_MESSAGE);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });

  it('keeps the generic join message when the media adapter fails with raw internal text', async () => {
    const user = userEvent.setup();
    // The hook reads the adapter at render, so the fake must be in place before mounting finishes.
    await createRuntimeAndMeeting(() => ({
      connect: async () => {
        throw new Error('livekit: ws closed 1006');
      },
    }));
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe(GENERIC_JOIN_MESSAGE);
    });
    expect(screen.getByTestId('error').textContent).not.toContain('livekit');
  });
});
