import { describe, expect, test } from 'bun:test';
import { ApiError } from '../../../../api/errors';
import type { TransportRequest } from '../../../../api/http';
import type { UploadSource } from '../../../../api/clients/blobs';
import { DriveUploadQueue, type UploadItem } from '../useDriveUploads';
import { isRetryableThumbnailError, THUMBNAIL_MAX_RETRIES, thumbnailRetryDelayMs } from '../thumbnailRetry';
import { FakeExternal, FakeTransport, HeldXhr, JPEG_BYTES, PDF_BYTES, harness, source, waitFor } from './uploadQueueDoubles';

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
      thumbnailRetryDelayMs: () => 0,
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    const thumbnailCall = transport.calls.find((c) => c.path.split('?')[0].endsWith('/thumbnail'));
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
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);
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
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toEqual([]);
  });

  test('no refresh when storing the thumbnail failed', async () => {
    const transport = new FakeTransport();
    transport.failThumbnail = true;
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      thumbnailRetryDelayMs: () => 0,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    expect(stored).toBe(0);
  });

  test('a thumbnail refused 503 busy is tried again and stored', async () => {
    const transport = new FakeTransport();
    transport.thumbnailFailures = [
      new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 }),
    ];
    const external = new FakeExternal();
    const waits: { status: number; retries: number }[] = [];
    const refreshed: string[] = [];
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      thumbnailRetryDelayMs: (error, retries) => {
        waits.push({ status: error instanceof ApiError ? error.status : 0, retries });
        return 0;
      },
      onAttached: () => refreshed.push('attached'),
      onThumbnailStored: () => refreshed.push('thumbnail'),
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(2);
    expect(waits).toEqual([{ status: 503, retries: 0 }]);
    expect(refreshed).toEqual(['attached', 'thumbnail']);
  });

  test('the first thumbnail PUT and its retry both carry the version id of the attach answer', async () => {
    class VersionedTransport extends FakeTransport {
      override async request<T>(req: TransportRequest): Promise<T> {
        const answer = await super.request<T>(req);
        if (req.path !== '/v1/workspace/files') return answer;
        return { ...answer, currentVersion: { id: 'version-7', versionNumber: 1 } };
      }
    }
    const transport = new VersionedTransport();
    transport.thumbnailFailures = [new ApiError({ status: 500, code: 'internal', message: 'later' })];
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: new FakeExternal().fetch,
      thumbnailRetryDelayMs: () => 0,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    for (let i = 0; i < 200 && stored === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const path = '/v1/workspace/assets/asset-1/thumbnail?versionId=version-7';
    expect(transport.calls.filter((c) => c.method === 'PUT').map((c) => c.path)).toEqual([path, path]);
  });

  test('an attach answer without a current version makes no thumbnail and sends none', async () => {
    class UnversionedTransport extends FakeTransport {
      override async request<T>(req: TransportRequest): Promise<T> {
        const answer = await super.request<T>(req);
        return req.path === '/v1/workspace/files' ? { ...answer, currentVersion: null } : answer;
      }
    }
    const transport = new UnversionedTransport();
    const seen = { made: 0, retried: 0 };
    const queue = new DriveUploadQueue({
      transport,
      external: new FakeExternal().fetch,
      thumbnailRetryDelayMs: () => {
        seen.retried += 1;
        return 0;
      },
      makeThumbnail: () => {
        seen.made += 1;
        return Promise.resolve(new Blob(['thumb'], { type: 'image/webp' }));
      },
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toEqual({ made: 0, retried: 0 });
    expect(transport.calls.filter((c) => c.method === 'PUT')).toEqual([]);
  });

  test('a thumbnail that fails once with a 500 is tried again and stored', async () => {
    const transport = new FakeTransport();
    transport.thumbnailFailures = [new ApiError({ status: 500, code: 'internal', message: 'later' })];
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      thumbnailRetryDelayMs: () => 0,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    await waitFor(queue, id, 'done');
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(2);
    expect(stored).toBe(1);
  });

  test('a thumbnail refused 503 busy stops at the retry limit and the upload still ends done', async () => {
    const transport = new FakeTransport();
    transport.thumbnailFailures = Array.from({ length: THUMBNAIL_MAX_RETRIES + 1 }, () =>
      new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 })
    );
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      thumbnailRetryDelayMs: () => 0,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

    const done = await waitFor(queue, id, 'done');
    expect(done.assetId).toBe('asset-1');
    expect(done.error).toBeNull();
    // One first try and THUMBNAIL_MAX_RETRIES more, then it gives up: a fifth try would land.
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(THUMBNAIL_MAX_RETRIES + 1);
    expect(stored).toBe(0);
  });

  test('a thumbnail refused for good is not tried again', async () => {
    for (const failure of [
      new ApiError({ status: 403, code: 'permission_denied', message: 'view only' }),
      new ApiError({ status: 503, code: 'unavailable', message: 'storage off', retryAfterSeconds: 60 }),
    ]) {
      const transport = new FakeTransport();
      transport.thumbnailFailures = [failure];
      const external = new FakeExternal();
      let stored = 0;
      const queue = new DriveUploadQueue({
        transport,
        external: external.fetch,
        thumbnailRetryDelayMs: () => 0,
        onThumbnailStored: () => {
          stored += 1;
        },
        makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
      });
      const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);

      await waitFor(queue, id, 'done');
      expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);
      expect(stored).toBe(0);
    }
  });

  test('cancelling during the wait for a thumbnail retry stops it at once', async () => {
    const transport = new FakeTransport();
    transport.thumbnailFailures = [
      new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 }),
    ];
    const external = new FakeExternal();
    let waiting = false;
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      // A wait far longer than the test: only the abort can end it inside the poll below.
      thumbnailRetryDelayMs: () => {
        waiting = true;
        return 60_000;
      },
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    for (let i = 0; i < 200 && !waiting; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(waiting).toBe(true);

    queue.cancelAll();
    await waitFor(queue, id, 'done');
    expect(stored).toBe(0);
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);
  });

  test('a refused thumbnail retries in the background without holding the row or the batch', async () => {
    const transport = new FakeTransport();
    transport.thumbnailFailures = [
      new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 }),
    ];
    const external = new FakeExternal();
    let waiting = false;
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      // A wait far longer than the test: the row must settle, and a sibling must store its
      // thumbnail and refresh, while this retry is still waiting it out.
      thumbnailRetryDelayMs: () => {
        waiting = true;
        return 60_000;
      },
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [first] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    for (let i = 0; i < 200 && !waiting; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(waiting).toBe(true);

    // Settled done while its retry still waits: the batch settle (and the merged refresh
    // it flushes) is not held by the backoff, and the upload slot is already free.
    const done = await waitFor(queue, first, 'done');
    expect(done.assetId).toBe('asset-1');

    const [second] = queue.enqueue([source('photo2.jpg', JPEG_BYTES, 'image/jpeg')], null);
    await waitFor(queue, second, 'done');
    for (let i = 0; i < 200 && stored === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(stored).toBe(1);
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(2);

    // Ending the queue clears the pending retry timer: no late try, no late refresh.
    queue.cancelAll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(2);
    expect(stored).toBe(1);
  });

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Refuses every file's first thumbnail try with busy, then holds each retry PUT briefly. */
  class CountingTransport extends FakeTransport {
    attempts = new Map<string, number>();
    retryInFlight = 0;
    retryPeak = 0;
    retryHoldMs = 40;

    override async request<T>(req: TransportRequest): Promise<T> {
      if (req.method === 'PUT' && req.path.split('?')[0].endsWith('/thumbnail')) {
        const attempt = (this.attempts.get(req.path) ?? 0) + 1;
        this.attempts.set(req.path, attempt);
        // The first try of every file meets the busy refusal; each retry is held
        // briefly, so a burst of simultaneous retry PUTs shows up in retryPeak.
        if (attempt === 1) {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 });
        }
        this.retryInFlight += 1;
        this.retryPeak = Math.max(this.retryPeak, this.retryInFlight);
        try {
          await sleep(this.retryHoldMs);
          return await super.request<T>(req);
        } finally {
          this.retryInFlight -= 1;
        }
      }
      return super.request<T>(req);
    }
  }

  /** A queue whose one thumbnail retry is waiting out a short delay when it returns. */
  async function queueWithBusyThumbnailRetry() {
    const transport = new FakeTransport();
    transport.thumbnailFailures = [
      new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 }),
    ];
    const external = new FakeExternal();
    const state = { waiting: false, stored: 0 };
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      // Short enough to fire inside the test, so only the abort can stop the retry.
      thumbnailRetryDelayMs: () => {
        state.waiting = true;
        return 100;
      },
      onThumbnailStored: () => {
        state.stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const [id] = queue.enqueue([source('photo.jpg', JPEG_BYTES, 'image/jpeg')], null);
    for (let i = 0; i < 200 && !state.waiting; i += 1) await sleep(5);
    expect(state.waiting).toBe(true);
    return { transport, queue, id, state };
  }

  test('cancelAll stops a detached thumbnail retry even after its row settled done', async () => {
    const { transport, queue, id, state } = await queueWithBusyThumbnailRetry();
    await waitFor(queue, id, 'done');

    queue.cancelAll();
    await sleep(350);
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);
    expect(state.stored).toBe(0);

    // The queue stays usable: the next spawn gets the fresh lifecycle cancelAll installed.
    const [next] = queue.enqueue([source('photo2.jpg', JPEG_BYTES, 'image/jpeg')], null);
    await waitFor(queue, next, 'done');
    for (let i = 0; i < 200 && state.stored === 0; i += 1) await sleep(5);
    expect(state.stored).toBe(1);
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(2);
  });

  test('cancelAll stops a detached thumbnail retry whose row was dismissed', async () => {
    const { transport, queue, id, state } = await queueWithBusyThumbnailRetry();
    await waitFor(queue, id, 'done');

    queue.dismiss(id);
    queue.cancelAll();
    await sleep(350);
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);
    expect(state.stored).toBe(0);
  });

  test('32 refused thumbnails retry two at a time and every one lands', async () => {
    const transport = new CountingTransport();
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      thumbnailRetryDelayMs: () => 0,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    const ids = queue.enqueue(
      Array.from({ length: 32 }, (_, i) => source(`photo-${i + 1}.jpg`, JPEG_BYTES, 'image/jpeg')),
      null
    );
    for (let i = 0; i < 600 && stored < 32; i += 1) await sleep(50);
    expect(stored).toBe(32);
    for (const id of ids) await waitFor(queue, id, 'done');
    expect(transport.retryPeak).toBeGreaterThan(0);
    expect(transport.retryPeak).toBeLessThanOrEqual(2);
    expect([...transport.attempts.values()]).toHaveLength(32);
    expect([...transport.attempts.values()].every((n) => n === 2)).toBe(true);
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(32);
  });

  test('cancelAll drops retries still queued for a retry slot', async () => {
    const transport = new CountingTransport();
    transport.retryHoldMs = 100;
    const external = new FakeExternal();
    let stored = 0;
    const queue = new DriveUploadQueue({
      transport,
      external: external.fetch,
      thumbnailRetryDelayMs: () => 0,
      onThumbnailStored: () => {
        stored += 1;
      },
      makeThumbnail: () => Promise.resolve(new Blob(['thumb'], { type: 'image/webp' })),
    });
    queue.enqueue(
      Array.from({ length: 4 }, (_, i) => source(`photo-${i + 1}.jpg`, JPEG_BYTES, 'image/jpeg')),
      null
    );
    // Two retry PUTs hold slots; the other two retries wait for one.
    for (let i = 0; i < 200 && !(transport.retryInFlight === 2 && transport.attempts.size === 4); i += 1) {
      await sleep(5);
    }
    expect(transport.retryInFlight).toBe(2);
    expect(transport.attempts.size).toBe(4);

    queue.cancelAll();
    await sleep(350);
    const totalAttempts = [...transport.attempts.values()].reduce((sum, n) => sum + n, 0);
    expect(totalAttempts).toBe(6);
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
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toEqual([]);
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
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toEqual([]);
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
      if (transport.calls.some((c) => c.path.split('?')[0].endsWith('/thumbnail'))) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transport.calls.filter((c) => c.path.split('?')[0].endsWith('/thumbnail'))).toHaveLength(1);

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

describe('thumbnail retry waits', () => {
  test('wait out the server Retry-After, capped, else double from the base', () => {
    const busy = new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 });
    expect(thumbnailRetryDelayMs(busy, 0)).toBe(5_000);
    expect(thumbnailRetryDelayMs(busy, 2)).toBe(5_000);
    const noHint = new ApiError({ status: 500, code: 'internal', message: 'later' });
    expect(thumbnailRetryDelayMs(noHint, 0)).toBe(1_000);
    expect(thumbnailRetryDelayMs(noHint, 1)).toBe(2_000);
    expect(thumbnailRetryDelayMs(noHint, 9)).toBe(30_000);
    const longHint = new ApiError({ status: 503, code: 'unavailable', message: 'off', retryAfterSeconds: 120 });
    expect(thumbnailRetryDelayMs(longHint, 0)).toBe(30_000);
  });

  test('only busy, throttled or failed calls are worth asking again', () => {
    const retryable = (init: ConstructorParameters<typeof ApiError>[0]) => isRetryableThumbnailError(new ApiError(init));
    expect(retryable({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 5 })).toBe(true);
    expect(retryable({ status: 503, code: 'unavailable', message: 'busy' })).toBe(true);
    expect(retryable({ status: 503, code: 'unavailable', message: 'off', retryAfterSeconds: 60 })).toBe(false);
    expect(retryable({ status: 429, code: 'rate_limited', message: 'slow', retryAfterSeconds: 2 })).toBe(true);
    expect(retryable({ status: 0, code: 'unavailable', message: 'offline' })).toBe(true);
    expect(retryable({ status: 500, code: 'internal', message: 'later' })).toBe(true);
    expect(retryable({ status: 403, code: 'permission_denied', message: 'view only' })).toBe(false);
    expect(retryable({ status: 404, code: 'not_found', message: 'gone' })).toBe(false);
    expect(retryable({ status: 409, code: 'conflict', message: 'changed' })).toBe(false);
    expect(retryable({ status: 400, code: 'invalid_request', message: 'bytes' })).toBe(false);
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    expect(isRetryableThumbnailError(aborted)).toBe(false);
  });
});
