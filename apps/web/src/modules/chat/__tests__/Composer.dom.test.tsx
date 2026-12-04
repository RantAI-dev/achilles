import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import { Composer } from '../Composer';

const AT = '2026-12-04T08:30:00.000Z';

function makeConv(): Conversation {
  return {
    id: 'c1',
    kind: 'channel',
    name: 'General',
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: AT,
    createdAt: AT,
    updatedAt: AT,
  };
}

function makeRuntime(
  handler: (req: TransportRequest) => Promise<unknown> | unknown,
  externalHandler?: FetchLike
): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      return (await handler(req)) as T;
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () =>
        externalHandler ?? (async () => new Response(null, { status: 200 })),
    },
    setActingUser() {},
    resetDemo() {},
  };
}

function blobHandlers(putOk: () => boolean) {
  return {
    handler: (req: TransportRequest): unknown => {
      if (req.method === 'POST' && req.path === '/v1/blobs') {
        return {
          blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 5, status: 'pending' },
          upload: {
            method: 'PUT',
            url: 'https://blobs.example/up/b-1',
            expiresAt: AT,
            headers: [{ name: 'Content-Type', value: 'text/plain' }],
          },
        };
      }
      if (req.method === 'POST' && req.path === '/v1/blobs/b-1/complete') {
        return {
          blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 5, status: 'ready' },
        };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    },
    external: (async (url, init) => {
      if (init?.method === 'PUT') {
        return new Response(null, { status: putOk() ? 200 : 500 });
      }
      void url;
      return new Response(null, { status: 404 });
    }) as FetchLike,
  };
}

function mountComposer(
  handler: (req: TransportRequest) => Promise<unknown> | unknown,
  external?: FetchLike,
  onSend: (body: string, attachmentIds: string[]) => Promise<unknown> = () => Promise.resolve(null)
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={makeRuntime(handler, external)}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <Composer conversation={makeConv()} onSend={onSend} />
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('Composer attachments', () => {
  it('keeps Send disabled while an upload failed and offers retry or remove', async () => {
    const user = userEvent.setup();
    const sends: { body: string; attachmentIds: string[] }[] = [];
    const { handler, external } = blobHandlers(() => false);

    mountComposer(handler, external, async (body, attachmentIds) => {
      sends.push({ body, attachmentIds });
      return null;
    });

    await user.type(screen.getByLabelText('Message input'), 'with a broken file');
    const fileInput = screen.getByLabelText('Attach files') as HTMLInputElement;
    await user.upload(fileInput, new File(['hello'], 'a.txt', { type: 'text/plain' }));

    // The upload fails; the chip keeps the file visible and offers retry and remove.
    await waitFor(() => {
      expect(screen.getByLabelText('Retry upload a.txt')).toBeTruthy();
    });
    expect(screen.getByLabelText('Remove a.txt')).toBeTruthy();
    expect(screen.getByText('a.txt')).toBeTruthy();

    const sendButton = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    await user.click(sendButton);
    expect(sends).toEqual([]);
  });

  it('recovers through retry and sends the attachment once it is ready', async () => {
    const user = userEvent.setup();
    const sends: { body: string; attachmentIds: string[] }[] = [];
    let uploadsSucceed = false;
    const { handler, external } = blobHandlers(() => uploadsSucceed);

    mountComposer(handler, external, async (body, attachmentIds) => {
      sends.push({ body, attachmentIds });
      return null;
    });

    const fileInput = screen.getByLabelText('Attach files') as HTMLInputElement;
    await user.upload(fileInput, new File(['hello'], 'a.txt', { type: 'text/plain' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Retry upload a.txt')).toBeTruthy();
    });
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);

    uploadsSucceed = true;
    await user.click(screen.getByLabelText('Retry upload a.txt'));
    await waitFor(
      () => {
        expect(screen.queryByLabelText('Retry upload a.txt')).toBeNull();
      },
      { timeout: 4000 }
    );

    await user.type(screen.getByLabelText('Message input'), 'now it works');
    const sendButton = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
    await user.click(sendButton);

    await waitFor(() => {
      expect(sends).toEqual([{ body: 'now it works', attachmentIds: ['b-1'] }]);
    });
  });

  it('keeps Send disabled while an upload is still in flight', async () => {
    const user = userEvent.setup();
    const sends: { body: string; attachmentIds: string[] }[] = [];
    let releasePut: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });

    mountComposer(
      (req) => {
        if (req.method === 'POST' && req.path === '/v1/blobs') {
          return {
            blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 5, status: 'pending' },
            upload: {
              method: 'PUT',
              url: 'https://blobs.example/up/b-1',
              expiresAt: AT,
              headers: [{ name: 'Content-Type', value: 'text/plain' }],
            },
          };
        }
        if (req.method === 'POST' && req.path === '/v1/blobs/b-1/complete') {
          return {
            blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 5, status: 'ready' },
          };
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
      (async (_url, init) => {
        if (init?.method === 'PUT') {
          await gate;
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      }) as FetchLike,
      async (body, attachmentIds) => {
        sends.push({ body, attachmentIds });
        return null;
      }
    );

    await user.type(screen.getByLabelText('Message input'), 'uploading');
    const fileInput = screen.getByLabelText('Attach files') as HTMLInputElement;
    await user.upload(fileInput, new File(['hello'], 'a.txt', { type: 'text/plain' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Remove a.txt')).toBeTruthy();
    });
    expect(screen.queryByLabelText('Retry upload a.txt')).toBeNull();
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);

    releasePut?.();
  });
});
