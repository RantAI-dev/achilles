// W3-31: attaching a file without a secure context must show the HTTPS message on the failed
// chip, not a generic failure. Drives the real Composer upload path (stageFiles -> uploadFile).
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { SECURE_CONTEXT_MESSAGE } from '../../../lib/subtleCrypto';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import type { Conversation } from '../../../api/clients/chat';
import { Composer } from '../Composer';

function makeConv(): Conversation {
  const at = '2026-12-04T08:30:00.000Z';
  return {
    id: 'c1',
    kind: 'channel',
    name: 'Room c1',
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
  };
}

function makeRuntime(): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      // The upload fails before any request: crypto.subtle is missing, so the sha256 never exists.
      throw new Error(`unexpected ${req.method} ${req.path}`);
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: async () => new Response(null, { status: 200 }),
    },
    setActingUser() {},
    resetDemo() {},
  };
}

function mountComposer() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={makeRuntime()}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <Composer conversation={makeConv()} onSend={() => Promise.resolve(null)} />
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('Composer attachment without crypto.subtle', () => {
  it('shows the HTTPS secure-context message on the failed attachment', async () => {
    const user = userEvent.setup();
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: original.getRandomValues.bind(original) },
      configurable: true,
    });
    try {
      mountComposer();

      const fileInput = screen.getByLabelText('Attach files') as HTMLInputElement;
      await user.upload(fileInput, new File(['hello'], 'a.txt', { type: 'text/plain' }));

      await waitFor(() => {
        expect(screen.getByText(SECURE_CONTEXT_MESSAGE)).toBeTruthy();
      });
      expect(screen.getByLabelText('Retry upload a.txt')).toBeTruthy();
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });
});
