import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import { useAttachmentDownload } from '../state/useChat';

const AT = '2026-12-04T08:30:00.000Z';

function makeRuntime(): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (req.method === 'GET' && req.path === '/v1/conversations/c1/attachments/b-1/download') {
        return {
          blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 2, status: 'ready' },
          download: { method: 'GET', url: 'https://blobs.example/dl/b-1', expiresAt: AT },
        } as T;
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    },
  };
  const external: FetchLike = async (url) => {
    if (url === 'https://blobs.example/dl/b-1') return new Response('hi', { status: 200 });
    return new Response(null, { status: 404 });
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => external },
    setActingUser() {},
    resetDemo() {},
  };
}

describe('objectUrlRefCounts reset', () => {
  // Test files share a process; URLs another file still holds would be revoked, and counted, here.
  beforeEach(resetAllStores);

  it('revokes held object URLs when resetAllStores runs', async () => {
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:reset-1';
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function Probe() {
        const dl = useAttachmentDownload('c1', 'b-1');
        return <span data-testid="dl">{dl.data ?? 'none'}</span>;
      }
      render(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider
              config={{ mode: 'api', hybrid: false }}
              capabilities={['chat']}
              migrated={['chat']}
            >
              <Probe />
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('dl').textContent).toBe('blob:reset-1');
      });
      expect(revoked).toEqual([]);

      act(() => {
        resetAllStores();
      });
      expect(revoked).toEqual(['blob:reset-1']);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  afterEach(() => {
    cleanup();
    resetAllStores();
  });
});
