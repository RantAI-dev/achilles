import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import { Composer } from '../Composer';

const AT = '2026-12-04T08:30:00.000Z';

function makeConv(id = 'c1'): Conversation {
  return {
    id,
    kind: 'channel',
    name: `Room ${id}`,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: AT,
    lastMessage: null,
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
        expectAbsent(screen.queryByLabelText('Retry upload a.txt'));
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
    expectAbsent(screen.queryByLabelText('Retry upload a.txt'));
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);

    releasePut?.();
  });

  it('aborts PUT and calls DELETE /v1/blobs/{id} when removing an uploading or failed attachment, but not a ready one', async () => {
    const user = userEvent.setup();
    const calls: Array<{ method: string; path: string }> = [];
    const putAborted: boolean[] = [];
    let releasePut: (() => void) | null = null;
    let putShouldFail = false;
    let nextBlobNum = 0;

    const handler = (req: TransportRequest): unknown => {
      calls.push({ method: req.method, path: req.path });
      if (req.method === 'POST' && req.path === '/v1/blobs') {
        nextBlobNum += 1;
        const id = `b-${nextBlobNum}`;
        return {
          blob: { id, filename: `${id}.txt`, contentType: 'text/plain', sizeBytes: 5, status: 'pending' },
          upload: {
            method: 'PUT',
            url: `https://blobs.example/up/${id}`,
            expiresAt: AT,
            headers: [{ name: 'Content-Type', value: 'text/plain' }],
          },
        };
      }
      if (req.method === 'POST' && req.path.endsWith('/complete')) {
        const id = req.path.split('/')[3];
        return {
          blob: { id, filename: `${id}.txt`, contentType: 'text/plain', sizeBytes: 5, status: 'ready' },
        };
      }
      if (req.method === 'DELETE' && req.path === '/v1/blobs/b-1') {
        return undefined;
      }
      if (req.method === 'DELETE' && req.path === '/v1/blobs/b-2') {
        return undefined;
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    };

    const external: FetchLike = (_url, init) => {
      if (init?.method === 'PUT') {
        if (putShouldFail) return Promise.resolve(new Response(null, { status: 500 }));
        if (releasePut === null) {
          return new Promise<Response>((resolve, reject) => {
            init.signal?.addEventListener(
              'abort',
              () => {
                putAborted.push(true);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true }
            );
            releasePut = () => resolve(new Response(null, { status: 200 }));
          });
        }
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    mountComposer(handler, external);
    const fileInput = screen.getByLabelText('Attach files') as HTMLInputElement;

    // 1. Uploading attachment: removing aborts its PUT and calls DELETE /v1/blobs/b-1.
    await user.upload(fileInput, new File(['hello'], 'uploading.txt', { type: 'text/plain' }));
    await waitFor(() => expect(screen.getByLabelText('Remove uploading.txt')).toBeTruthy());
    await waitFor(() => expect(releasePut).not.toBeNull());
    await user.click(screen.getByLabelText('Remove uploading.txt'));
    await waitFor(() => {
      expect(putAborted).toEqual([true]);
      expect(calls).toContainEqual({ method: 'DELETE', path: '/v1/blobs/b-1' });
    });

    // 2. Failed attachment: removing calls DELETE /v1/blobs/b-2.
    putShouldFail = true;
    await user.upload(fileInput, new File(['hello'], 'failed.txt', { type: 'text/plain' }));
    await waitFor(() => expect(screen.getByLabelText('Retry upload failed.txt')).toBeTruthy());
    await user.click(screen.getByLabelText('Remove failed.txt'));
    await waitFor(() => {
      expect(calls).toContainEqual({ method: 'DELETE', path: '/v1/blobs/b-2' });
    });

    // 3. Ready attachment: removing does NOT call DELETE /v1/blobs/b-3.
    putShouldFail = false;
    await user.upload(fileInput, new File(['hello'], 'ready.txt', { type: 'text/plain' }));
    await waitFor(() => {
      expect(calls).toContainEqual({ method: 'POST', path: '/v1/blobs/b-3/complete' });
    });
    await user.click(screen.getByLabelText('Remove ready.txt'));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/blobs/b-3')).toBe(false);
  });

  it('preserves draft text and attachments when switching away from and returning to a conversation', async () => {
    const user = userEvent.setup();
    const { handler, external } = blobHandlers(() => true);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (conv: Conversation) => (
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={makeRuntime(handler, external)}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <Composer conversation={conv} onSend={() => Promise.resolve(null)} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(makeConv('c1')));
    await user.type(screen.getByLabelText('Message input'), 'unsent draft');
    await user.upload(
      screen.getByLabelText('Attach files') as HTMLInputElement,
      new File(['hello'], 'a.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(screen.getByText('a.txt')).toBeTruthy());

    view.rerender(wrap(makeConv('c2')));
    expect((screen.getByLabelText('Message input') as HTMLInputElement).value).toBe('');
    expectAbsent(screen.queryByText('a.txt'));

    view.rerender(wrap(makeConv('c1')));
    expect((screen.getByLabelText('Message input') as HTMLInputElement).value).toBe('unsent draft');
    expect(screen.getByText('a.txt')).toBeTruthy();
  });
});

describe('Composer height publishing (W2-24)', () => {
  interface FakeObserver {
    callback: ResizeObserverCallback;
  }
  const observers: FakeObserver[] = [];
  const RealResizeObserver = globalThis.ResizeObserver;
  let composerHeight = 138;

  class FakeResizeObserver {
    private readonly entry: FakeObserver;
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback };
      observers.push(this.entry);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      const at = observers.indexOf(this.entry);
      if (at >= 0) observers.splice(at, 1);
    }
  }

  function fireResize(): void {
    for (const o of [...observers]) o.callback([], {} as ResizeObserver);
  }

  const realGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

  // happy-dom has no layout, so the composer's height is stubbed.
  beforeEach(() => {
    composerHeight = 138;
    observers.length = 0;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.tagName === 'FORM') {
        return { height: composerHeight, width: 390, top: 0, left: 0, right: 390, bottom: composerHeight, x: 0, y: 0, toJSON: () => {} } as DOMRect;
      }
      return realGetBoundingClientRect.call(this);
    };
  });

  afterEach(() => {
    globalThis.ResizeObserver = RealResizeObserver;
    // The real method lives on Element.prototype; assigning it back would leave a copy here that
    // hides later stubs of Element.prototype from other test files in this process.
    delete (HTMLElement.prototype as Partial<HTMLElement>).getBoundingClientRect;
    document.documentElement.style.removeProperty('--composer-height');
  });

  it('publishes the height, follows a grow from a reply bar, and removes it on unmount', () => {
    const handler = () => ({});
    const { unmount } = mountComposer(handler);
    expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('138px');

    composerHeight = 200;
    act(() => fireResize());
    expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('200px');

    unmount();
    expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('');
  });
});

describe('Composer multi-line text', () => {
  const mountPlain = () => {
    const sends: string[] = [];
    mountComposer(
      () => null,
      undefined,
      async (body) => {
        sends.push(body);
        return null;
      }
    );
    return { sends, input: screen.getByLabelText('Message input') as HTMLTextAreaElement };
  };

  it('adds a line with Shift+Enter and sends every line with Enter', async () => {
    const user = userEvent.setup();
    const { sends, input } = mountPlain();

    await user.type(input, 'Two notes:{Shift>}{Enter}{/Shift}1. Slide 4');
    expect(sends).toEqual([]);
    await user.type(input, '{Enter}');

    expect(sends).toEqual(['Two notes:\n1. Slide 4']);
    expect(input.value).toBe('');
  });

  it('does not send on the Enter that confirms an IME candidate in Safari (keyCode 229)', () => {
    const { sends, input } = mountPlain();
    fireEvent.change(input, { target: { value: 'にほん' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(sends).toEqual([]);
    expect(input.value).toBe('にほん');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    expect(sends).toEqual(['にほん']);
  });

  it('keeps Enter as a new line on a touch device, where the button sends', async () => {
    const realMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('coarse'),
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as typeof window.matchMedia;
    try {
      const user = userEvent.setup();
      const { sends, input } = mountPlain();

      await user.type(input, 'one{Enter}two');
      expect(sends).toEqual([]);
      await user.click(screen.getByRole('button', { name: 'Send' }));

      expect(sends).toEqual(['one\ntwo']);
    } finally {
      window.matchMedia = realMatchMedia;
    }
  });

  it('inserts a picked emoji at the caret', async () => {
    const user = userEvent.setup();
    const { input } = mountPlain();

    await user.type(input, 'ab');
    input.setSelectionRange(1, 1);
    await user.click(screen.getByRole('button', { name: 'Insert emoji' }));
    await user.click((await screen.findAllByRole('button', { name: '👍' }))[0] as HTMLElement);

    await waitFor(() => expect(input.value).toBe('a👍b'));
  });
});
