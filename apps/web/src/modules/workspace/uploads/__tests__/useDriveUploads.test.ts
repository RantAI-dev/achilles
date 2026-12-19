import { describe, expect, test } from 'bun:test';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../../api/http';
import { DriveUploadQueue, type UploadItem, type UploadSource } from '../useDriveUploads';

const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 1, 2, 3, 4]);
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\nqueue bytes\n');

function source(name: string, bytes: Uint8Array, type: string): UploadSource {
  return {
    name,
    type,
    size: bytes.byteLength,
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(0) as ArrayBuffer),
  };
}

interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  rawBody?: { contentType: string };
}

class FakeTransport implements Transport {
  calls: RecordedCall[] = [];
  inits = 0;
  attachAttempts: string[] = [];
  deletes: string[] = [];
  failInitWith: ApiError | null = null;
  attachFailures = 0;
  completeFailures = 0;
  failThumbnail = false;
  deleteFailures = 0;
  deleteMissing = false;
  thumbnailGate: Promise<void> | null = null;
  firstUploadExpired = false;
  attachGate: Promise<void> | null = null;
  initGate: Promise<void> | null = null;
  completeGate: Promise<void> | null = null;
  realUploadUrl = false;
  /** When set, an abort during the held attach means the server committed it: the DELETE then conflicts. */
  attachCommitsOnAbort = false;
  /** When set, an abort during the held attach rejects it without committing. */
  attachRejectsOnAbort = false;
  /** When set, the attach fails once its gate releases. */
  attachFailsAfterGate = false;
  committedAttach = false;

  async request<T>(req: TransportRequest): Promise<T> {
    this.calls.push({
      method: req.method,
      path: req.path,
      body: req.body,
      ...(req.rawBody ? { rawBody: { contentType: req.rawBody.contentType } } : {}),
    });
    if (req.method === 'POST' && req.path === '/v1/workspace/uploads') {
      if (this.failInitWith) throw this.failInitWith;
      this.inits += 1;
      if (this.initGate) await this.initGate;
      const n = this.inits;
      const expired = this.firstUploadExpired && n === 1;
      return {
        blob: { id: `blob-${n}`, status: 'pending' },
        upload: {
          method: 'PUT',
          url: this.realUploadUrl
            ? `https://storage.example/demo-uploads/blob-${n}?token=t${n}`
            : `https://blobs.demo.invalid/demo-uploads/blob-${n}?token=t${n}`,
          headers: [{ name: 'Content-Type', value: 'application/octet-stream' }],
          expiresAt: expired ? '2000-01-01T00:00:00.000Z' : '2999-01-01T00:00:00.000Z',
        },
      } as T;
    }
    if (req.method === 'POST' && req.path.endsWith('/complete')) {
      if (this.completeFailures > 0) {
        this.completeFailures -= 1;
        throw new ApiError({ status: 409, code: 'conflict', message: 'PUT missing' });
      }
      if (this.completeGate) await this.completeGate;
      return { blob: { id: req.path.split('/')[3], status: 'ready' } } as T;
    }
    if (req.method === 'POST' && req.path === '/v1/workspace/files') {
      const body = req.body as { blobId: string };
      this.attachAttempts.push(body.blobId);
      if (this.attachFailures > 0) {
        this.attachFailures -= 1;
        throw new ApiError({ status: 502, code: 'upstream_failed', message: 'later' });
      }
      if (this.attachGate && (this.attachCommitsOnAbort || this.attachRejectsOnAbort)) {
        const aborted = new Promise<never>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            if (this.attachCommitsOnAbort) this.committedAttach = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
        await Promise.race([this.attachGate, aborted]);
      } else if (this.attachGate) {
        await this.attachGate;
      }
      if (this.attachFailsAfterGate) {
        throw new ApiError({ status: 502, code: 'upstream_failed', message: 'later' });
      }
      return { id: 'asset-1', kind: 'file', currentVersion: { versionNumber: 1 } } as T;
    }
    if (req.method === 'DELETE' && req.path.startsWith('/v1/blobs/')) {
      this.deletes.push(req.path.split('/')[3]);
      if (this.committedAttach) {
        throw new ApiError({ status: 409, code: 'conflict', message: 'attached' });
      }
      if (this.deleteMissing) {
        throw new ApiError({ status: 404, code: 'not_found', message: 'gone' });
      }
      if (this.deleteFailures > 0) {
        this.deleteFailures -= 1;
        throw new ApiError({ status: 502, code: 'upstream_failed', message: 'later' });
      }
      return undefined as T;
    }
    if (req.method === 'PUT' && req.path.endsWith('/thumbnail')) {
      if (this.thumbnailGate) await this.thumbnailGate;
      if (this.failThumbnail) {
        throw new ApiError({ status: 500, code: 'internal', message: 'no thumbnail' });
      }
      return { id: 'asset-1' } as T;
    }
    throw new Error(`unexpected request ${req.method} ${req.path}`);
  }
}

class FakeExternal {
  puts: string[] = [];
  failFirstPut = false;
  hangPuts = false;

  fetch: FetchLike = (url, init) => {
    this.puts.push(url);
    if (this.hangPuts) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    if (this.failFirstPut && this.puts.length === 1) {
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  };
}

/** A held XHR the test drives: partial progress first, then the load that lands the PUT. */
class HeldXhr {
  static last: HeldXhr | null = null;
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 200;

  open(): void {}
  setRequestHeader(): void {}
  send(): void {
    HeldXhr.last = this;
  }
  abort(): void {
    this.onabort?.();
  }
  reportPartial(): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
  }
  land(): void {
    this.onload?.();
  }
}

const SETTLED: ReadonlySet<UploadItem['status']> = new Set(['done', 'failed', 'cancelled']);

/** Waits for `status`; settling in another state ends the wait at once, so a broken rule fails by name, not by timeout. */
async function waitFor(queue: DriveUploadQueue, id: string, status: UploadItem['status']): Promise<UploadItem> {
  for (let i = 0; i < 200; i += 1) {
    const item = queue.getSnapshot().find((u) => u.id === id);
    if (item?.status === status) return item;
    if (item && SETTLED.has(item.status)) {
      throw new Error(`upload ${id} settled as ${item.status}, not ${status}: ${JSON.stringify(item)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`upload ${id} never reached ${status}; now ${JSON.stringify(queue.getSnapshot())}`);
}

function harness() {
  const transport = new FakeTransport();
  const external = new FakeExternal();
  const blobCancelled: string[] = [];
  const queue = new DriveUploadQueue({
    transport,
    external: external.fetch,
    onBlobCancelled: () => blobCancelled.push('cancelled'),
  });
  return { transport, external, queue, blobCancelled };
}

describe('DriveUploadQueue', () => {
  test('a failed PUT retries the PUT, not the init', async () => {
    const { transport, external, queue } = harness();
    external.failFirstPut = true;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);

    const failed = await waitFor(queue, id, 'failed');
    expect(failed.step).toBe('uploading');
    expect(failed.retryable).toBe(true);

    queue.retry(id);
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(transport.inits).toBe(1);
    expect(external.puts).toHaveLength(2);
    expect(external.puts[0]).toBe(external.puts[1]);
    expect(transport.attachAttempts).toEqual(['blob-1']);
  });

  test('a failed attach retries the attach with the same blobId (one init in total)', async () => {
    const { transport, queue } = harness();
    transport.attachFailures = 1;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);

    const failed = await waitFor(queue, id, 'failed');
    expect(failed.step).toBe('attaching');

    queue.retry(id);
    await waitFor(queue, id, 'done');
    expect(transport.inits).toBe(1);
    expect(transport.attachAttempts).toEqual(['blob-1', 'blob-1']);
  });

  test('cancel during upload deletes the pending blob and attaches nothing', async () => {
    const { transport, external, queue } = harness();
    external.hangPuts = true;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    await waitFor(queue, id, 'uploading');
    expect(external.puts).toHaveLength(1);

    queue.cancel(id);
    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
    expect(transport.attachAttempts).toEqual([]);
  });

  test('409 workspace_storage_limit_reached ends failed with no retry', async () => {
    const { transport, queue } = harness();
    transport.failInitWith = new ApiError({
      status: 409,
      code: 'workspace_storage_limit_reached',
      message: 'full',
    });
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);

    const failed = await waitFor(queue, id, 'failed');
    expect(failed.step).toBe('starting');
    expect(failed.retryable).toBe(false);
  });

  test('a thumbnail failure still ends done', async () => {
    const transport = new FakeTransport();
    transport.failThumbnail = true;
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    const thumbnailCall = transport.calls.find((c) => c.path.endsWith('/thumbnail'));
    expect(thumbnailCall?.rawBody?.contentType).toBe('image/webp');
  });

  test('a stored thumbnail refreshes the asset reads once, after the attach refresh', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    const refreshed: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onAttached: () => refreshed.push('attached'),
      onThumbnailStored: () => refreshed.push('thumbnail'),
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    expect(refreshed).toEqual(['attached', 'thumbnail']);
    expect(transport.calls.filter((c) => c.path.endsWith('/thumbnail'))).toHaveLength(1);
  });

  test('no refresh when no thumbnail was made', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(null),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    expect(stored).toBe(0);
    expect(transport.calls.filter((c) => c.path.endsWith('/thumbnail'))).toEqual([]);
  });

  test('no refresh when storing the thumbnail failed', async () => {
    const transport = new FakeTransport();
    transport.failThumbnail = true;
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    expect(stored).toBe(0);
  });

  test('no refresh when the queue was aborted while the thumbnail was made', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let releaseThumbnail: () => void = () => {};
    const thumbnailGate = new Promise<Blob | null>((resolve) => {
      releaseThumbnail = () => resolve(new Blob(['thumb'], { type: 'image/webp' }));
    });
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => thumbnailGate,
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    for (let i = 0; i < 200; i += 1) {
      if (queue.getSnapshot().find((u) => u.id === id)?.assetId === 'asset-1') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(queue.getSnapshot().find((u) => u.id === id)?.assetId).toBe('asset-1');

    queue.cancelAll();
    releaseThumbnail();
    await waitFor(queue, id, 'done');
    expect(stored).toBe(0);
    expect(transport.calls.filter((c) => c.path.endsWith('/thumbnail'))).toEqual([]);
  });

  test('a thumbnailStored throw after the store still settles done', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onThumbnailStored: () => {
        throw new Error('refresh failed');
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(done.error).toBeNull();
  });

  test('a failed PUT against an expired target cancels and starts again', async () => {
    const { transport, external, queue } = harness();
    transport.firstUploadExpired = true;
    external.failFirstPut = true;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    await waitFor(queue, id, 'failed');

    queue.retry(id);
    await waitFor(queue, id, 'done');
    expect(transport.deletes).toEqual(['blob-1']);
    expect(transport.inits).toBe(2);
    expect(external.puts[1]).toContain('blob-2');
    expect(transport.attachAttempts).toEqual(['blob-2']);
  });

  test('an attach that answers after the abort settles done, not stuck attaching', async () => {
    const { transport, queue } = harness();
    let releaseAttach: () => void = () => {};
    transport.attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    for (let i = 0; i < 200 && transport.attachAttempts.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transport.attachAttempts).toEqual(['blob-1']);

    queue.cancel(id);
    releaseAttach();
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
  });

  test('an onAttached throw after the attach still settles done', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onAttached: () => {
        throw new Error('refresh failed');
      },
    });
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(done.error).toBeNull();
  });

  test('cancel after the attach is a no-op and the row settles done', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let releaseThumbnail: () => void = () => {};
    const thumbnailGate = new Promise<Blob | null>((resolve) => {
      releaseThumbnail = () => resolve(new Blob(['thumb'], { type: 'image/webp' }));
    });
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      makeThumbnail: () => thumbnailGate,
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    for (let i = 0; i < 200; i += 1) {
      if (queue.getSnapshot().find((u) => u.id === id)?.assetId === 'asset-1') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(queue.getSnapshot().find((u) => u.id === id)?.assetId).toBe('asset-1');

    queue.cancel(id);
    expect(transport.deletes).toEqual([]);
    releaseThumbnail();
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
  });

  test('cancelAll while a thumbnail is being made sends no thumbnail PUT', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let releaseThumbnail: () => void = () => {};
    const thumbnailGate = new Promise<Blob | null>((resolve) => {
      releaseThumbnail = () => resolve(new Blob(['thumb'], { type: 'image/webp' }));
    });
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      makeThumbnail: () => thumbnailGate,
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    for (let i = 0; i < 200; i += 1) {
      if (queue.getSnapshot().find((u) => u.id === id)?.assetId === 'asset-1') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(queue.getSnapshot().find((u) => u.id === id)?.assetId).toBe('asset-1');

    queue.cancelAll();
    releaseThumbnail();
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(transport.deletes).toEqual([]);
    expect(transport.calls.filter((c) => c.path.endsWith('/thumbnail'))).toEqual([]);
  });

  test('no refresh when the queue is aborted while the thumbnail PUT is in flight', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let releasePut: () => void = () => {};
    transport.thumbnailGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    // The PUT has started and is held at the gate; aborting the queue now still lets this
    // fake PUT land, so only the queue's post-store abort check can hold the refresh back.
    for (let i = 0; i < 200; i += 1) {
      if (transport.calls.some((c) => c.path.endsWith('/thumbnail'))) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transport.calls.filter((c) => c.path.endsWith('/thumbnail'))).toHaveLength(1);

    queue.cancelAll();
    releasePut();
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(stored).toBe(0);
  });

  test('cancelAll aborts running uploads and cancels queued ones without a PUT', async () => {
    const { external, queue } = harness();
    external.hangPuts = true;
    const ids = queue.enqueue(
      ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map((name) => source(name, PDF_BYTES, 'application/pdf')),
      null
    );
    await waitFor(queue, ids[0], 'uploading');
    expect(external.puts).toHaveLength(3);

    queue.cancelAll();
    for (const id of ids) {
      const item = await waitFor(queue, id, 'cancelled');
      expect(item.assetId).toBeNull();
    }
    expect(external.puts).toHaveLength(3);
  });

  test('a done or cancelled item drops its bytes and source; a failed one keeps them for retry', async () => {
    const internalOf = (queue: DriveUploadQueue, id: string) =>
      (
        queue as unknown as {
          items: Map<string, { bytes: ArrayBuffer | null; source: unknown }>;
        }
      ).items.get(id)!;

    const doneHarness = harness();
    const [doneId] = doneHarness.queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    await waitFor(doneHarness.queue, doneId, 'done');
    expect(internalOf(doneHarness.queue, doneId).bytes).toBeNull();
    expect(internalOf(doneHarness.queue, doneId).source).toBeNull();

    const cancelHarness = harness();
    cancelHarness.external.hangPuts = true;
    const [cancelId] = cancelHarness.queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    await waitFor(cancelHarness.queue, cancelId, 'uploading');
    cancelHarness.queue.cancel(cancelId);
    await waitFor(cancelHarness.queue, cancelId, 'cancelled');
    expect(internalOf(cancelHarness.queue, cancelId).bytes).toBeNull();
    expect(internalOf(cancelHarness.queue, cancelId).source).toBeNull();

    const failHarness = harness();
    failHarness.external.failFirstPut = true;
    const [failId] = failHarness.queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    await waitFor(failHarness.queue, failId, 'failed');
    expect(internalOf(failHarness.queue, failId).bytes).not.toBeNull();
    expect(internalOf(failHarness.queue, failId).source).not.toBeNull();
  });

  test('a non-retryable failure drops its bytes and source, and retry stays a no-op', async () => {
    const { transport, queue } = harness();
    transport.failInitWith = new ApiError({
      status: 409,
      code: 'workspace_storage_limit_reached',
      message: 'full',
    });
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    const failed = await waitFor(queue, id, 'failed');
    expect(failed.retryable).toBe(false);
    const internal = (
      queue as unknown as {
        items: Map<string, { bytes: ArrayBuffer | null; source: unknown }>;
      }
    ).items.get(id)!;
    expect(internal.bytes).toBeNull();
    expect(internal.source).toBeNull();

    queue.retry(id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const after = queue.getSnapshot().find((u) => u.id === id);
    expect(after?.status).toBe('failed');
    expect(after?.retryable).toBe(false);
    expect(transport.inits).toBe(0);
  });

  test('a complete conflict re-PUTs while the target is ahead, with one init', async () => {
    const { transport, external, queue } = harness();
    transport.completeFailures = 1;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);

    await waitFor(queue, id, 'done');
    expect(transport.inits).toBe(1);
    expect(external.puts).toHaveLength(2);
    expect(transport.attachAttempts).toEqual(['blob-1']);
  });

  test('a complete conflict against an expired target cancels and starts again', async () => {
    const { transport, external, queue } = harness();
    transport.firstUploadExpired = true;
    transport.completeFailures = 1;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);

    await waitFor(queue, id, 'done');
    expect(transport.deletes).toEqual(['blob-1']);
    expect(transport.inits).toBe(2);
    expect(external.puts).toHaveLength(2);
    expect(external.puts[1]).toContain('blob-2');
    expect(transport.attachAttempts).toEqual(['blob-2']);
  });

  test('an init refused 403 or 404 ends failed with no retry', async () => {
    for (const failure of [
      new ApiError({ status: 403, code: 'permission_denied', message: 'view only' }),
      new ApiError({ status: 404, code: 'not_found', message: 'hidden' }),
    ]) {
      const { transport, queue } = harness();
      transport.failInitWith = failure;
      const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
      const failed = await waitFor(queue, id, 'failed');
      expect(failed.step).toBe('starting');
      expect(failed.retryable).toBe(false);
    }
  });

  test('a cancel racing the init answer deletes the blob the late answer created', async () => {
    const { transport, external, queue } = harness();
    let releaseInit: () => void = () => {};
    transport.initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    for (let i = 0; i < 200 && transport.inits === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transport.inits).toBe(1);

    queue.cancel(id);
    releaseInit();
    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
    expect(external.puts).toEqual([]);
    expect(transport.attachAttempts).toEqual([]);
  });

  test('the row progress moves 0 -> partial -> 1 while the PUT and complete are held', async () => {
    const transport = new FakeTransport();
    transport.realUploadUrl = true;
    let releaseComplete: () => void = () => {};
    transport.completeGate = new Promise<void>((resolve) => {
      releaseComplete = resolve;
    });
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({ transport, external: external.fetch });
    const realXhr = globalThis.XMLHttpRequest;
    (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = HeldXhr;
    HeldXhr.last = null;
    try {
      const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
      await waitFor(queue, id, 'uploading');
      for (let i = 0; i < 200 && HeldXhr.last === null; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const xhr = HeldXhr.last!;
      expect(xhr).not.toBeNull();
      expect(queue.getSnapshot().find((u) => u.id === id)?.progress).toBe(0);

      xhr.reportPartial();
      const partial = queue.getSnapshot().find((u) => u.id === id)?.progress ?? -1;
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(1);

      xhr.land();
      await waitFor(queue, id, 'finishing');
      expect(queue.getSnapshot().find((u) => u.id === id)?.progress).toBe(1);

      releaseComplete();
      await waitFor(queue, id, 'done');
    } finally {
      (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = realXhr;
    }
  });

  test('at most three uploads run at once', async () => {
    const { external, queue } = harness();
    external.hangPuts = true;
    const ids = queue.enqueue(
      ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map((name) => source(name, PDF_BYTES, 'application/pdf')),
      null
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(external.puts).toHaveLength(3);
    queue.cancel(ids[0]);
    await waitFor(queue, ids[0], 'cancelled');
  });
});

describe('DriveUploadQueue with the server upload limits', () => {
  test('a file over the limit is refused before any request and the rest of the selection still uploads', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      getUploadLimits: () => ({ maxBytes: 1024, storageConfigured: true }),
    });
    const big = source('big.zip', PDF_BYTES, 'application/zip');
    const oversized: UploadSource = { ...big, size: 2048 };
    const [bigId, smallId] = queue.enqueue(
      [oversized, source('small.pdf', PDF_BYTES, 'application/pdf')],
      null
    );

    const refused = await waitFor(queue, bigId, 'failed');
    expect(refused.message).toContain('big.zip');
    expect(refused.message).toContain('1 KB');
    expect(refused.retryable).toBe(false);
    expect(refused.error).toBeNull();

    await waitFor(queue, smallId, 'done');
    // Only the small file reached the server: one init, carrying its name and real size.
    expect(transport.inits).toBe(1);
    expect(external.puts).toHaveLength(1);
    const init = transport.calls.find((c) => c.path === '/v1/workspace/uploads');
    expect((init?.body as { filename: string }).filename).toBe('small.pdf');
  });

  test('a file exactly at the limit still uploads', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      getUploadLimits: () => ({ maxBytes: PDF_BYTES.byteLength, storageConfigured: true }),
    });
    const [id] = queue.enqueue([source('exact.pdf', PDF_BYTES, 'application/pdf')], null);

    const done = await waitFor(queue, id, 'done');
    expect(done.message ?? null).toBeNull();
    expect(transport.inits).toBe(1);
    expect(external.puts).toHaveLength(1);
  });

  test('with storage off every file is refused before any request, with the reason', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      getUploadLimits: () => ({ maxBytes: null, storageConfigured: false }),
    });
    const [id] = queue.enqueue([source('small.pdf', PDF_BYTES, 'application/pdf')], null);

    const refused = await waitFor(queue, id, 'failed');
    expect(refused.message).toBe(
      'Uploads are turned off here. Ask your administrator to set up file storage.'
    );
    expect(refused.retryable).toBe(false);
    expect(transport.calls).toEqual([]);
    expect(external.puts).toEqual([]);
  });

  test('a retry after storage went off sends nothing, and works again once storage is back', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let storageConfigured = true;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      getUploadLimits: () => ({ maxBytes: null, storageConfigured }),
    });
    transport.failInitWith = new ApiError({ status: 502, code: 'upstream_failed', message: 'later' });
    const [id] = queue.enqueue([source('plan.pdf', PDF_BYTES, 'application/pdf')], null);
    expect((await waitFor(queue, id, 'failed')).retryable).toBe(true);
    const sent = transport.calls.length;

    transport.failInitWith = null;
    storageConfigured = false;
    queue.retry(id);
    const refused = await waitFor(queue, id, 'failed');
    expect(refused.message).toBe(
      'Uploads are turned off here. Ask your administrator to set up file storage.'
    );
    expect(refused.error).toBeNull();
    expect(transport.calls).toHaveLength(sent);

    storageConfigured = true;
    queue.retry(id);
    expect((await waitFor(queue, id, 'done')).message ?? null).toBeNull();
  });

  test('a waiting file is checked against the limit of the moment it starts', async () => {
    const transport = new FakeTransport();
    const external = new FakeExternal();
    let maxBytes = PDF_BYTES.byteLength;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      getUploadLimits: () => ({ maxBytes, storageConfigured: true }),
    });
    let release = () => {};
    transport.completeGate = new Promise((resolve) => {
      release = resolve;
    });
    const ids = queue.enqueue(
      ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map((name) => source(name, PDF_BYTES, 'application/pdf')),
      null
    );
    for (const id of ids.slice(0, 3)) await waitFor(queue, id, 'finishing');

    maxBytes = 2;
    release();
    const refused = await waitFor(queue, ids[3], 'failed');
    expect(refused.message).toBe('"d.pdf" is larger than the 2 B limit for one file.');
    expect(refused.retryable).toBe(false);
    expect(transport.inits).toBe(3);
    for (const id of ids.slice(0, 3)) await waitFor(queue, id, 'done');
  });

  test('cancel after a failed attach deletes the ready blob and reports the freed space', async () => {
    const { transport, queue, blobCancelled } = harness();
    transport.attachFailures = 1;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);

    const failed = await waitFor(queue, id, 'failed');
    expect(failed.step).toBe('attaching');

    queue.cancel(id);
    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
    expect(blobCancelled).toHaveLength(1);
    const internal = (
      queue as unknown as {
        items: Map<string, { bytes: ArrayBuffer | null; source: unknown }>;
      }
    ).items.get(id)!;
    // The payload is dropped once the landed cancel settles the row.
    for (let i = 0; i < 200 && internal.bytes !== null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(internal.bytes).toBeNull();
    expect(internal.source).toBeNull();
  });

  test('a failed cancel after a failed attach restores the row so retry still attaches', async () => {
    const { transport, queue, blobCancelled } = harness();
    transport.attachFailures = 1;
    transport.deleteFailures = 1;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    await waitFor(queue, id, 'failed');

    queue.cancel(id);
    // The row settles cancelled at once; the failed DELETE brings it back as failed.
    await waitFor(queue, id, 'cancelled').catch(() => undefined);
    for (let i = 0; i < 200; i += 1) {
      const now = queue.getSnapshot().find((u) => u.id === id);
      if (now?.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const restored = queue.getSnapshot().find((u) => u.id === id);
    expect(restored?.status).toBe('failed');
    expect(restored?.retryable).toBe(true);
    expect(transport.deletes).toEqual(['blob-1']);
    expect(blobCancelled).toHaveLength(0);

    queue.retry(id);
    await waitFor(queue, id, 'done');
    expect(transport.attachAttempts).toEqual(['blob-1', 'blob-1']);
  });

  test('cancel while the attach is in flight but already committed ends done and refreshes', async () => {
    const transport = new FakeTransport();
    transport.attachFailsAfterGate = true;
    transport.committedAttach = true;
    let releaseAttach: () => void = () => {};
    transport.attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const external = new FakeExternal();
    const refreshed: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onAttached: () => refreshed.push('attached'),
    });
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    for (let i = 0; i < 200 && transport.attachAttempts.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transport.attachAttempts).toEqual(['blob-1']);

    queue.cancel(id);
    queue.cancel(id);
    // The cancel waits for the attach answer: no abort, no DELETE while it is still open.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.deletes).toEqual([]);
    expect(queue.getSnapshot().find((u) => u.id === id)?.status).toBe('attaching');

    releaseAttach();
    let done: UploadItem | undefined;
    for (let i = 0; i < 200; i += 1) {
      done = queue.getSnapshot().find((u) => u.id === id);
      if (done?.status === 'done') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(done?.status).toBe('done');
    // The attach answer was lost, so no asset id is known; the panel's done wording needs
    // none, and no wrong open action is offered for it.
    expect(done?.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
    expect(refreshed).toEqual(['attached']);
  });

  test('cancelling a failed upload whose blob is already gone stays cancelled', async () => {
    const { transport, queue, blobCancelled } = harness();
    transport.attachFailures = 1;
    transport.deleteMissing = true;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    await waitFor(queue, id, 'failed');

    queue.cancel(id);
    await waitFor(queue, id, 'cancelled');
    for (let i = 0; i < 200 && blobCancelled.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(blobCancelled).toHaveLength(1);
    expect(queue.getSnapshot().find((u) => u.id === id)?.status).toBe('cancelled');
  });

  test('a failed cancel of a failed upload says the cancel failed', async () => {
    const { transport, queue } = harness();
    transport.attachFailures = 1;
    transport.deleteFailures = 1;
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    const failed = await waitFor(queue, id, 'failed');
    expect(failed.step).toBe('attaching');
    expect(failed.message ?? null).toBeNull();

    queue.cancel(id);
    let restored: UploadItem | undefined;
    for (let i = 0; i < 200; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      restored = queue.getSnapshot().find((u) => u.id === id);
      if (restored?.status === 'failed' && restored.message) break;
    }
    expect(restored?.status).toBe('failed');
    expect(restored?.message).toBe('Could not cancel this upload. Try again.');
    expect(restored?.retryable).toBe(true);

    queue.retry(id);
    const done = await waitFor(queue, id, 'done');
    expect(done.message ?? null).toBeNull();
  });
});

describe('DriveUploadQueue cancel during attaching', () => {
  async function heldAttach(transport: FakeTransport): Promise<() => void> {
    let releaseAttach: () => void = () => {};
    transport.attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    return () => releaseAttach();
  }

  async function startedAttach(queue: DriveUploadQueue, transport: FakeTransport): Promise<string> {
    const [id] = queue.enqueue([source('a.pdf', PDF_BYTES, 'application/pdf')], null);
    for (let i = 0; i < 200 && transport.attachAttempts.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transport.attachAttempts).toEqual(['blob-1']);
    return id;
  }

  async function waitForDeletes(transport: FakeTransport, count: number): Promise<void> {
    for (let i = 0; i < 200 && transport.deletes.length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  test('a late attach success after Cancel ends done and refreshes, with no DELETE', async () => {
    const transport = new FakeTransport();
    const releaseAttach = await heldAttach(transport);
    const external = new FakeExternal();
    const refreshed: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onAttached: () => refreshed.push('attached'),
    });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    const waiting = queue.getSnapshot().find((u) => u.id === id);
    expect(waiting?.status).toBe('attaching');
    expect(waiting?.cancelPending).toBe(true);
    expect(transport.deletes).toEqual([]);

    releaseAttach();
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(done.cancelPending ?? false).toBe(false);
    expect(transport.deletes).toEqual([]);
    expect(refreshed).toEqual(['attached']);
  });

  test('an attach failure after Cancel sends one DELETE, and a 204 ends cancelled', async () => {
    const transport = new FakeTransport();
    transport.attachFailsAfterGate = true;
    const releaseAttach = await heldAttach(transport);
    const external = new FakeExternal();
    const blobCancelled: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onBlobCancelled: () => blobCancelled.push('cancelled'),
    });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.deletes).toEqual([]);

    releaseAttach();
    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
    expect(blobCancelled).toHaveLength(1);
  });

  test('a DELETE failure after the attach failed restores the row as failed, and Retry attaches again', async () => {
    const transport = new FakeTransport();
    transport.attachFailsAfterGate = true;
    transport.deleteFailures = 1;
    const releaseAttach = await heldAttach(transport);
    const external = new FakeExternal();
    const blobCancelled: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onBlobCancelled: () => blobCancelled.push('cancelled'),
    });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    releaseAttach();
    let restored: UploadItem | undefined;
    for (let i = 0; i < 200; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      restored = queue.getSnapshot().find((u) => u.id === id);
      if (restored?.status === 'failed' && restored.message) break;
    }
    expect(restored?.status).toBe('failed');
    expect(restored?.step).toBe('attaching');
    expect(restored?.message).toBe('Could not cancel this upload. Try again.');
    expect(restored?.retryable).toBe(true);
    expect(transport.deletes).toEqual(['blob-1']);
    expect(blobCancelled).toHaveLength(0);

    transport.attachFailsAfterGate = false;
    queue.retry(id);
    await waitFor(queue, id, 'done');
    expect(transport.attachAttempts).toEqual(['blob-1', 'blob-1']);
  });

  test('an attach that never answers is aborted after the bound, then the DELETE goes out', async () => {
    const transport = new FakeTransport();
    transport.attachRejectsOnAbort = true;
    transport.attachGate = new Promise<void>(() => {});
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      attachCancelWaitMs: 60,
    });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.deletes).toEqual([]);

    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
  });

  test('a second Cancel while the first waits sends no DELETE and loses no success', async () => {
    const transport = new FakeTransport();
    const releaseAttach = await heldAttach(transport);
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({ transport, external: external.fetch });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    queue.cancel(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.deletes).toEqual([]);
    expect(queue.getSnapshot().find((u) => u.id === id)?.status).toBe('attaching');

    releaseAttach();
    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(transport.deletes).toEqual([]);
  });

  test('dismiss during the wait keeps the pending cancel: the DELETE still goes out, with no timer left', async () => {
    const transport = new FakeTransport();
    transport.attachRejectsOnAbort = true;
    transport.attachGate = new Promise<void>(() => {});
    const external = new FakeExternal();
    const blobCancelled: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      onBlobCancelled: () => blobCancelled.push('cancelled'),
    });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    expect(queue.getSnapshot().find((u) => u.id === id)?.cancelPending).toBe(true);
    expect(transport.deletes).toEqual([]);

    queue.dismiss(id);
    expect(queue.getSnapshot().find((u) => u.id === id)).toBeUndefined();
    // The gate never releases: only the dismiss abort can settle the attach, well before
    // the 30 s bound, and the deferred DELETE still follows.
    await waitForDeletes(transport, 1);
    expect(transport.deletes).toEqual(['blob-1']);
    for (let i = 0; i < 200 && blobCancelled.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(blobCancelled).toHaveLength(1);
  });

  test('cancelAll during the wait aborts at once and sends the DELETE once', async () => {
    const transport = new FakeTransport();
    transport.attachRejectsOnAbort = true;
    transport.attachGate = new Promise<void>(() => {});
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({ transport, external: external.fetch });
    const id = await startedAttach(queue, transport);

    queue.cancel(id);
    expect(transport.deletes).toEqual([]);

    queue.cancelAll();
    await waitForDeletes(transport, 1);
    expect(transport.deletes).toEqual(['blob-1']);
    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.assetId).toBeNull();
    expect(transport.deletes).toEqual(['blob-1']);
  });
});
