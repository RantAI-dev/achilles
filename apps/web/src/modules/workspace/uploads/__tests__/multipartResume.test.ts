// Large uploads that are cancelled, left behind by a reload, or running beside small ones.
import { QueryClient } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { TransportRequest } from '../../../../api/http';
import { advanceCheck } from '../../../../demo/multipartVerify';
import { resetAllStores } from '../../../../store/resetRegistry';
import { driveUploadSession } from '../driveUploadStore';
import { MULTIPART_MESSAGES, UPLOAD_LIFETIME_MS } from '../multipartRules';
import {
  bigFile,
  demoUploads,
  dropQueues,
  hang,
  LIMITS,
  MIB,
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
const UPLOAD = /\/v1\/blobs\/multipart\/[^/]+$/;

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

/** A reload while `complete` is on its way: the row asks for the file, then the server takes it. */
async function completedAfterReload(demo: Demo) {
  let sent: TransportRequest | undefined;
  demo.hooks.before = (req) => {
    if (!COMPLETE.test(req.path)) return;
    sent = req;
    return new Promise<void>(() => {});
  };
  const first = demo.queue();
  first.enqueue([bigFile('interview.wav')], null);
  await until(() => sent !== undefined, 'the complete');
  const { queue, id } = await reload(demo, first);
  await reaches(queue, id(), 'interrupted');
  demo.hooks.before = undefined;
  await demo.transport.request({ ...sent!, signal: undefined });
  return { queue, id: id(), blobId: [...demo.parts.uploads.keys()][0], puts: demo.puts.length };
}

/** The server gives a checked upload back to the sender, and storage no longer lists part 3. */
async function reopenedWhileChecked(demo: Demo, queue: ReturnType<Demo['queue']>, id: string, blobId: string) {
  await reaches(queue, id, 'checking');
  await until(() => demo.clock.sleeping === 1, 'the check wait');
  const upload = demo.parts.uploads.get(blobId)!;
  upload.state = 'open';
  upload.parts.delete(3);
  queue.wake(blobId);
  await until(() => !['checking', 'uploading'].includes(row(queue, id).status), () => row(queue, id));
}

/** The row asks for the file and shows what storage has; the same file then finishes the upload. */
async function finishesFromTheChosenFile(demo: Demo, queue: ReturnType<Demo['queue']>, id: string, blobId: string) {
  const held = 2 * demo.parts.partSize(demo.parts.uploads.get(blobId)!, 1);
  expect(row(queue, id)).toMatchObject({ status: 'interrupted', sentBytes: held, progress: held / (17 * MIB) });
  const sent = demo.puts.length;

  queue.resume(id, bigFile('interview.wav'));
  await reaches(queue, id, 'checking');
  expect(demo.puts.slice(sent)).toEqual([3]);
  await demo.check(blobId);
  queue.wake(blobId);
  await reaches(queue, id, 'done');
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

  test('a file chosen while the server verifies is attached without another PUT', async () => {
    const demo = demoUploads();
    const { queue, id, blobId, puts } = await completedAfterReload(demo);
    await advanceCheck(demo.store, blobId, false);
    expect(demo.parts.uploads.get(blobId)!.state).toBe('verifying');

    queue.resume(id, bigFile('interview.wav'));
    await reaches(queue, id, 'checking');
    await advanceCheck(demo.store, blobId, false);
    queue.wake(blobId);
    await reaches(queue, id, 'done');
    expect(demo.puts.length).toBe(puts);
    expect(demo.asked('POST', ATTACH)).toHaveLength(1);
    expect(demo.records.list()).toHaveLength(0);
  });

  test('a file chosen when the upload is already ready is attached, also on a retry', async () => {
    const demo = demoUploads();
    const { queue, id, blobId, puts } = await completedAfterReload(demo);
    await demo.check(blobId);
    let refuse = true;
    demo.hooks.before = (req) => {
      if (!refuse || !ATTACH.test(req.path)) return;
      refuse = false;
      throw new Error('the attach was lost');
    };

    queue.resume(id, bigFile('interview.wav'));
    await reaches(queue, id, 'failed');
    const asked = demo.asked('GET', UPLOAD).length;
    queue.retry(id);
    await reaches(queue, id, 'done');
    // The file is no longer to be compared, so the retry only attaches.
    expect(demo.asked('GET', UPLOAD)).toHaveLength(asked);
    expect(demo.puts.length).toBe(puts);
    expect(demo.records.list()).toHaveLength(0);
  });

  test('a part that reaches storage late is still held against the chosen file', async () => {
    const demo = demoUploads();
    const before = await halfSent(demo);
    const { queue, id } = await reload(demo, before.queue);
    await reaches(queue, id(), 'interrupted');
    const sent = demo.puts.length;

    // Parts 1 and 2 as sent; part 3 has a digest, and storage does not list it yet.
    const bytes = new Uint8Array(await bigFile('interview.wav').arrayBuffer());
    bytes[bytes.length - 1] = 9;
    queue.resume(id(), new File([bytes], 'interview.wav', { lastModified: 1_700_000_000_000 }));
    await until(() => !['hashing', 'uploading'].includes(row(queue, id()).status), 'the comparison');

    expect(row(queue, id())).toMatchObject({ status: 'interrupted', message: MULTIPART_MESSAGES.notSameFile });
    expect(demo.puts.length).toBe(sent);
  });

  test('an upload reopened after the chosen file was dropped asks for the file again', async () => {
    const demo = demoUploads();
    const { queue, id, blobId } = await completedAfterReload(demo);
    queue.resume(id, bigFile('interview.wav'));
    await reopenedWhileChecked(demo, queue, id, blobId);
    await finishesFromTheChosenFile(demo, queue, id, blobId);
  });

  test('an upload reopened during a check that a reload resumed asks for the file', async () => {
    const demo = demoUploads();
    const before = await beingChecked(demo);
    const { queue, id } = await reload(demo, before.queue);
    await reopenedWhileChecked(demo, queue, id(), before.blobId);
    await finishesFromTheChosenFile(demo, queue, id(), before.blobId);
  });

  test('a retry on an upload past its expiresAt says that it expired', async () => {
    const demo = demoUploads();
    demo.hooks.put = async () => new Response(null, { status: 400 });
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('interview.wav')], null);
    await until(() => (demo.clock.advance(8000), row(queue, id).status === 'failed'), 'the row fails');
    // A tab left open for more than a day.
    [...demo.parts.uploads.values()][0].expiresAtMs = Date.now() - 1;
    demo.hooks.put = undefined;

    queue.retry(id);
    await until(() => !['hashing', 'uploading'].includes(row(queue, id).status), 'the answer');
    expect(row(queue, id)).toMatchObject({ status: 'expired', message: MULTIPART_MESSAGES.expired });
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

test('asking for another person\'s queue leaves this one alone', async () => {
  const demo = demoUploads();
  const deps = {
    transport: demo.transport,
    external: demo.external,
    versionDoor: { transport: demo.transport, external: demo.external },
    queryClient: new QueryClient(),
  };
  const session = (userId: string) => driveUploadSession({ epoch: 1, userId, orgId: 'org' }, deps);
  // A session asks before the tab closes while it sends; bun alone has no window.
  const bare = !('window' in globalThis);
  if (bare) Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  const first = session('one');
  first.limits = LIMITS;
  const signals: AbortSignal[] = [];
  demo.hooks.put = (_n, init) => {
    signals.push(init.signal!);
    return hang(init);
  };
  const [id] = first.queue.enqueue([bigFile('interview.wav')], null);
  await until(() => signals.length === 3, 'three PUTs');

  expect(session('two')).not.toBe(first);
  // The first person's upload goes on.
  expect(row(first.queue, id).status).toBe('uploading');
  expect(signals.some((signal) => signal.aborted)).toBe(false);
  first.queue.cancel(id);
  // Gone before the reset: other stores read more of a window than this one has.
  if (bare) delete (globalThis as { window?: unknown }).window;
  expect(session('one')).toBe(first);
  resetAllStores();
  expect(session('one')).not.toBe(first);
});
