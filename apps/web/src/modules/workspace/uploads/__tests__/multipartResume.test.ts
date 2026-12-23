// Large uploads that are cancelled, left behind by a reload, or running beside small ones.
import { QueryClient } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { resetAllStores } from '../../../../store/resetRegistry';
import { driveUploadSession } from '../driveUploadStore';
import { MULTIPART_MESSAGES, UPLOAD_LIFETIME_MS } from '../multipartRules';
import {
  bigFile,
  demoUploads,
  dropQueues,
  hang,
  reaches,
  row,
  until,
  installMemorySessionStorage,
} from './multipartHarness';

let removeStorage = () => {};
beforeAll(() => {
  removeStorage = installMemorySessionStorage();
});
afterAll(() => removeStorage());
const locksBefore = Object.getOwnPropertyDescriptor(navigator, 'locks');
afterEach(() => {
  dropQueues();
  sessionStorage.clear();
  if (locksBefore) Object.defineProperty(navigator, 'locks', locksBefore);
  else delete (navigator as { locks?: unknown }).locks;
});

type Demo = ReturnType<typeof demoUploads>;
const COMPLETE = /\/complete$/;
const PARTS = /\/parts$/;
const START = /\/v1\/workspace\/uploads\/multipart$/;
const ATTACH = /\/v1\/workspace\/files$/;

/** A queue whose third part hangs, so the server holds parts 1 and 2. */
async function halfSent(demo: Demo, file = bigFile('interview.wav')) {
  demo.hooks.put = (partNumber, init, forward) => (partNumber === 3 ? hang(init) : forward());
  const queue = demo.queue();
  const [id] = queue.enqueue([file], null);
  await until(() => [...demo.parts.uploads.values()][0]?.parts.size === 2, 'two parts stored');
  const blobId = [...demo.parts.uploads.keys()][0];
  return { queue, id, blobId };
}

/** A queue whose file is all sent and being checked. */
async function beingChecked(demo: Demo) {
  const queue = demo.queue();
  const [id] = queue.enqueue([bigFile('interview.wav')], null);
  await reaches(queue, id, 'checking');
  await until(() => demo.clock.sleeping === 1, 'the check wait');
  return { queue, id, blobId: [...demo.parts.uploads.keys()][0] };
}

/** The page loads again: a new queue over the same records. */
async function reload(demo: Demo, before: ReturnType<Demo['queue']>) {
  before.drop();
  demo.hooks.put = undefined;
  const queue = demo.queue();
  await queue.restore(demo.records.list());
  return { queue, id: () => queue.getSnapshot()[0].id };
}

describe('cancel', () => {
  test('cancel_aborts_and_frees_the_quota', async () => {
    const demo = demoUploads();
    const { queue, id, blobId } = await halfSent(demo);
    expect(demo.store.workspaceFiles.reservations.has(blobId)).toBe(true);
    queue.cancel(id);

    expect(row(queue, id).status).toBe('cancelled');
    await until(() => !demo.store.workspaceFiles.reservations.has(blobId), 'the reservation goes');
    expect(demo.parts.uploads.get(blobId)!.state).toBe('aborted');
    expect(demo.counts.cancelled).toBe(1);
    expect(demo.records.list()).toHaveLength(0);
    expect(demo.asked('POST', COMPLETE)).toHaveLength(0);
  });

  test('cancel stops the PUTs in flight', async () => {
    const demo = demoUploads();
    const signals: AbortSignal[] = [];
    demo.hooks.put = (_n, init) => {
      signals.push(init.signal!);
      return hang(init);
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('interview.wav')], null);
    await until(() => signals.length === 3, 'three PUTs');
    queue.cancel(id);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
  });

  test('a cancel while the start is in flight deletes what it created', async () => {
    const demo = demoUploads();
    let release = () => {};
    demo.hooks.after = (req) =>
      START.test(req.path) ? new Promise<void>((resolve) => (release = resolve)) : undefined;
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('interview.wav')], null);
    await until(() => demo.parts.uploads.size === 1, 'the start');
    queue.cancel(id);
    release();
    await until(() => [...demo.parts.uploads.values()][0].state === 'aborted', 'the delete');
    expect(demo.puts).toHaveLength(0);
  });

  test('cancel_while_checking_removes_the_blob_when_ready', async () => {
    const demo = demoUploads();
    const { queue, id, blobId } = await beingChecked(demo);
    queue.cancel(id);
    expect(row(queue, id)).toMatchObject({ status: 'checking', cancelPending: true });
    await until(() => demo.clock.sleeping === 1, 'the DELETE answered 409');
    expect(demo.store.chat.blobs.has(blobId)).toBe(true);
    // The aborted run has ended by now: the row must still say it is cancelling.
    expect(row(queue, id)).toMatchObject({ status: 'checking', cancelPending: true });

    await demo.check(blobId);
    demo.clock.advance(3000);
    await reaches(queue, id, 'cancelled');
    expect(demo.store.workspaceFiles.reservations.has(blobId)).toBe(false);
    expect(demo.asked('DELETE', new RegExp(`/v1/blobs/${blobId}$`))).toHaveLength(1);
    expect(demo.asked('POST', ATTACH)).toHaveLength(0);
  });

  test('a_failed_check_after_cancel_ends_cancelled', async () => {
    const demo = demoUploads();
    demo.parts.failNextCheck = true;
    const { queue, id, blobId } = await beingChecked(demo);
    queue.cancel(id);
    await until(() => demo.clock.sleeping === 1, 'the DELETE answered 409');
    await demo.check(blobId);
    demo.clock.advance(3000);
    await reaches(queue, id, 'cancelled');
    expect(row(queue, id).message).toBeNull();
  });
});

describe('after a reload', () => {
  test('resume_refuses_a_different_file', async () => {
    const demo = demoUploads();
    const before = await halfSent(demo);
    const { queue, id } = await reload(demo, before.queue);
    await reaches(queue, id(), 'interrupted');
    const sent = demo.puts.length;

    queue.resume(id(), bigFile('other.wav'));
    expect(row(queue, id()).message).toBe(MULTIPART_MESSAGES.notSameFile);
    // Same name and size, other bytes: only the digests can tell.
    queue.resume(id(), bigFile('interview.wav', 17, 9));
    await until(() => row(queue, id()).message === MULTIPART_MESSAGES.notSameFile && row(queue, id()).status === 'interrupted');
    expect(demo.puts.length).toBe(sent);
    expect(demo.records.list()).toHaveLength(1);
  });

  test('resume_sends_only_the_missing_parts', async () => {
    const demo = demoUploads();
    const before = await halfSent(demo);
    const { queue, id } = await reload(demo, before.queue);
    const interrupted = await reaches(queue, id(), 'interrupted');
    expect(interrupted.sentBytes).toBe(2 * demo.parts.partSize(demo.parts.uploads.get(before.blobId)!, 1));
    const sent = demo.puts.length;

    queue.resume(id(), bigFile('interview.wav'));
    await reaches(queue, id(), 'checking');
    expect(demo.puts.slice(sent)).toEqual([3]);
    await demo.check(before.blobId);
    queue.wake(before.blobId);
    await reaches(queue, id(), 'done');
  });

  test('a_reload_while_checking_attaches_without_the_file', async () => {
    const demo = demoUploads();
    const before = await beingChecked(demo);
    const { queue, id } = await reload(demo, before.queue);
    await reaches(queue, id(), 'checking');
    await demo.check(before.blobId);
    queue.wake(before.blobId);
    await reaches(queue, id(), 'done');
    expect(demo.asked('POST', ATTACH)).toHaveLength(1);
    expect(demo.records.list()).toHaveLength(0);
  });

  test('a record the server no longer knows, or older than a day, expired', async () => {
    const demo = demoUploads();
    const before = await halfSent(demo);
    demo.parts.uploads.clear();
    const gone = await reload(demo, before.queue);
    await reaches(gone.queue, gone.id(), 'expired');
    expect(row(gone.queue, gone.id()).message).toBe(MULTIPART_MESSAGES.expired);
    expect(demo.records.list()).toHaveLength(0);

    const later = demoUploads();
    const second = await halfSent(later);
    later.clock.advance(UPLOAD_LIFETIME_MS + 1);
    const asked = later.requests.length;
    const old = await reload(later, second.queue);
    await reaches(old.queue, old.id(), 'expired');
    expect(later.requests.length).toBe(asked);
  });

  test('an upload the server says has expired is not resumed, however young its record', async () => {
    const demo = demoUploads();
    const before = await halfSent(demo);
    // The server still calls it open until its clean-up comes by; only `expiresAt` tells.
    demo.parts.uploads.get(before.blobId)!.expiresAtMs = demo.clock.now() - 1;
    const { queue, id } = await reload(demo, before.queue);

    await reaches(queue, id(), 'expired');
    expect(row(queue, id()).message).toBe(MULTIPART_MESSAGES.expired);
    expect(demo.records.list()).toHaveLength(0);
  });

  test('a_second_tab_leaves_the_upload_alone', async () => {
    const held = new Set<string>();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        async request(name: string, _options: unknown, run: (lock: object | null) => unknown) {
          if (held.has(name)) return run(null);
          held.add(name);
          try {
            return await run({ name });
          } finally {
            held.delete(name);
          }
        },
      },
    });
    const demo = demoUploads();
    const first = await halfSent(demo);
    const asked = demo.requests.length;
    // A duplicated tab: the same records, while the first tab still owns the upload.
    const copy = demo.queue();
    await copy.restore(demo.records.list());
    expect(copy.getSnapshot()).toEqual([]);
    expect(demo.requests.length).toBe(asked);
    expect(demo.records.list()).toHaveLength(1);

    first.queue.drop();
    await until(() => held.size === 0, 'the lock is free');
    await copy.restore(demo.records.list());
    expect(copy.getSnapshot()).toHaveLength(1);
  });

  test('sign-out forgets the records even when the Drive never opened after the reload', async () => {
    const demo = demoUploads();
    const before = await halfSent(demo);
    before.queue.drop();
    expect(demo.records.list()).toHaveLength(1);
    resetAllStores();
    expect(demo.records.list()).toHaveLength(0);
  });

  test('storage that throws only takes away the resume', async () => {
    const demo = demoUploads();
    const setItem = sessionStorage.setItem;
    sessionStorage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    try {
      const queue = demo.queue();
      const [id] = queue.enqueue([bigFile('interview.wav')], null);
      await reaches(queue, id, 'checking');
    } finally {
      sessionStorage.setItem = setItem;
    }
  });
});

describe('beside other uploads', () => {
  test('small_files_keep_their_slots', async () => {
    const demo = demoUploads();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    demo.hooks.put = async (partNumber, init, forward) => {
      if (partNumber) return hang(init);
      await gate;
      return forward();
    };
    const queue = demo.queue();
    const small = (name: string) => new File([`%PDF-1.7 ${name}`], name, { type: 'application/pdf' });
    const [first, second] = queue.enqueue([bigFile('a.bin'), bigFile('b.bin')], null);
    const smalls = queue.enqueue(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map(small), null);
    // Three parts of the large file and three small files, all in flight together.
    await until(
      () => demo.puts.filter(Boolean).length === 3 && demo.puts.filter((n) => !n).length === 3,
      () => demo.puts
    );
    expect(demo.asked('POST', START)).toHaveLength(1);
    expect(row(queue, second).status).toBe('starting');
    release();
    for (const id of smalls) await reaches(queue, id, 'done');
    // The next large file starts once the first is out of the way.
    queue.cancel(first);
    await until(() => demo.asked('POST', START).length === 2, 'the second large file starts');
  });

  test('leaving keeps the large upload and drops the small rows', async () => {
    const demo = demoUploads();
    demo.hooks.put = (partNumber, init, forward) => (partNumber ? hang(init) : forward());
    const queue = demo.queue();
    const [large] = queue.enqueue([bigFile('a.bin')], null);
    queue.enqueue([new File(['%PDF-1.7 x'], 'a.pdf', { type: 'application/pdf' })], null);
    await until(() => demo.asked('POST', PARTS).length === 1, 'the parts');
    expect(queue.isSendingLarge()).toBe(true);
    queue.leave();
    expect(queue.getSnapshot().map((u) => u.id)).toEqual([large]);
    expect(row(queue, large).status).toBe('uploading');
  });
});

test('asking for another person\'s queue leaves this one alone', () => {
  const demo = demoUploads();
  const deps = {
    transport: demo.transport,
    external: demo.external,
    versionDoor: { transport: demo.transport, external: demo.external },
    queryClient: new QueryClient(),
  };
  const session = (userId: string) => driveUploadSession({ epoch: 1, userId, orgId: 'org' }, deps);
  const first = session('one');
  expect(session('two')).not.toBe(first);
  expect(session('one')).toBe(first);
  resetAllStores();
  expect(session('one')).not.toBe(first);
});
