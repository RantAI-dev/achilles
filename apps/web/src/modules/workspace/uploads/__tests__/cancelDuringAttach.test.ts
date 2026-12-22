import { describe, expect, test } from 'bun:test';
import { DriveUploadQueue, type UploadItem } from '../useDriveUploads';
import { FakeExternal, FakeTransport, PDF_BYTES, source, waitFor } from './uploadQueueDoubles';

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

  test.each(['waiting', 'dismissed'])('a DELETE that never answers frees its slot at the bound (%s)', async (how) => {
    const transport = new FakeTransport();
    transport.attachFailsAfterGate = true;
    transport.deleteGate = new Promise<void>(() => {});
    const releaseAttach = await heldAttach(transport);
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({ transport, external: external.fetch, attachCancelWaitMs: 60 });
    const ids = queue.enqueue(
      ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map((name) => source(name, PDF_BYTES, 'application/pdf')),
      null
    );
    for (let i = 0; i < 200 && transport.attachAttempts.length < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (const id of ids.slice(0, 3)) queue.cancel(id);
    releaseAttach();
    await waitForDeletes(transport, 3);
    transport.attachFailsAfterGate = false;
    if (how === 'dismissed') for (const id of ids.slice(0, 3)) queue.dismiss(id);

    await waitFor(queue, ids[3], 'done');
    if (how === 'dismissed') return;
    const first = queue.getSnapshot().find((u) => u.id === ids[0]);
    expect(first?.status).toBe('failed');
    expect(first?.message).toBe('Could not cancel this upload. Try again.');
    expect(first?.cancelPending).toBe(false);
  });

  test('the row keeps Cancelling… while its DELETE is open, and a second Cancel sends none', async () => {
    const transport = new FakeTransport();
    transport.attachFailsAfterGate = true;
    let releaseDelete: () => void = () => {};
    transport.deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const releaseAttach = await heldAttach(transport);
    const external = new FakeExternal();
    const queue = new DriveUploadQueue({ transport, external: external.fetch });
    const id = await startedAttach(queue, transport);
    queue.cancel(id);
    releaseAttach();
    await waitForDeletes(transport, 1);

    // Another upload emits a fresh snapshot while the DELETE is open.
    queue.enqueue([source('b.pdf', PDF_BYTES, 'application/pdf')], null);
    expect(queue.getSnapshot().find((u) => u.id === id)?.cancelPending).toBe(true);
    queue.cancel(id);
    releaseDelete();
    const cancelled = await waitFor(queue, id, 'cancelled');
    expect(cancelled.cancelPending).toBe(false);
    expect(transport.deletes).toEqual(['blob-1']);
  });

  test('Cancel again after a failed cancel ends done when the file was attached after all', async () => {
    const transport = new FakeTransport();
    transport.attachFailsAfterGate = true;
    transport.deleteFailures = 1;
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
    releaseAttach();
    await waitFor(queue, id, 'failed');

    transport.committedAttach = true;
    queue.cancel(id);
    // The row shows cancelled until the 409 answers.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const done = await waitFor(queue, id, 'done');
    expect(done.message).toBeNull();
    expect(refreshed).toEqual(['attached']);
    expect(transport.deletes).toEqual(['blob-1', 'blob-1']);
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
