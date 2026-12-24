// Sign-out and large uploads: the server is told while the session still stands, once per upload,
// and nothing keeps the person signed in.
import '@testing-library/react';
import { afterEach, describe, expect, it, jest } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { ApiError } from '../../api/errors';
import type { TransportRequest } from '../../api/http';
import type { AppRuntime } from '../../api/runtime';
import {
  bigFile,
  demoUploads,
  hang,
  LIMITS,
  reaches,
  until,
} from '../../modules/workspace/uploads/__tests__/multipartHarness';
import { driveUploadSession, setDriveUploadClock } from '../../modules/workspace/uploads/driveUploadStore';
import { CHECK_POLL_MS } from '../../modules/workspace/uploads/multipartRules';
import { registerBeforeSignOut, runBeforeSignOut } from '../../store/beforeSignOut';
import { resetAllStores } from '../../store/resetRegistry';
import { useSession, type Session } from '../SessionContext';
import { SessionProvider } from '../SessionProvider';

const ME = {
  capabilities: [],
  organization: { id: 'org-1', name: 'Achilles', slug: 'achilles', role: 'member' },
  user: { id: 'ada', displayName: 'Ada Lovelace', email: 'ada@lovelace.dev' },
} as unknown as Parameters<typeof SessionProvider>[0]['me'];

afterEach(() => {
  jest.useRealTimers();
  cleanup();
  resetAllStores();
  setDriveUploadClock(undefined);
  sessionStorage.clear();
});

/** The signed-in shell beside a Drive queue. `events` says what left the page, in order. */
function signedIn() {
  const events: string[] = [];
  const demo = demoUploads();
  const hooks: {
    remove?: (req: TransportRequest) => Promise<void>;
    logout?: () => void;
    /** How the logout request ends; at once and well when unset. */
    answer?: () => Promise<void>;
  } = {};
  demo.hooks.before = async (req) => {
    if (req.method !== 'DELETE') return;
    events.push(`DELETE ${req.path.replace(/[^/]+$/, ':id')}`);
    await hooks.remove?.(req);
  };
  const door = { transport: demo.transport, external: demo.external };
  setDriveUploadClock(demo.clock);
  const session = driveUploadSession(
    { epoch: 1, userId: 'ada', orgId: 'org-1' },
    { ...door, versionDoor: door, queryClient: new QueryClient() }
  );
  session.limits = LIMITS;

  const runtime = {
    router: {
      auth: {
        request: async () => {
          hooks.logout?.();
          events.push('logout');
          await hooks.answer?.();
        },
      },
    },
  } as unknown as AppRuntime;
  let signOut!: Session['signOut'];
  function Probe() {
    signOut = useSession().signOut;
    return null;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider me={ME} runtime={runtime} navigate={() => events.push('left')}>
        <Probe />
      </SessionProvider>
    </QueryClientProvider>
  );
  return { demo, session, queue: session.queue, events, hooks, signOut: () => signOut() };
}

/** A large upload with its first parts on the way, so the server holds a blob for it. */
async function sending() {
  const page = signedIn();
  /** The signal of every part PUT. */
  const parts: AbortSignal[] = [];
  page.demo.hooks.put = (_n, init) => {
    parts.push(init.signal!);
    return hang(init);
  };
  page.queue.enqueue([bigFile('town-hall.mp4')], null);
  await until(() => page.demo.puts.length > 0, 'a part on its way');
  return { ...page, parts };
}

/** Time for a request that should not exist to leave after all. */
const idle = () => new Promise((resolve) => setTimeout(resolve, 50));

const START = /\/v1\/workspace\/uploads\/multipart$/;

/** Lets every answer already given be read, without moving any timer. */
async function settle() {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

const ABORT = 'DELETE /v1/blobs/multipart/:id';

describe('signing out with a large upload', () => {
  it('stops sending, and its DELETE leaves before the logout request, once', async () => {
    const page = await sending();
    // Waits for its turn: it must neither start now nor be asked to be deleted.
    page.queue.enqueue([bigFile('minutes.mp4')], null);
    await page.signOut();

    expect(page.events).toEqual([ABORT, 'logout', 'left']);
    expect(page.parts.every((signal) => signal.aborted)).toBe(true);
    expect([...page.demo.parts.uploads.values()].map((upload) => upload.state)).toEqual(['aborted']);
  });

  it('logs out within the click when the server holds no large upload', async () => {
    const page = signedIn();
    page.demo.hooks.put = (_n, init) => hang(init);
    page.queue.enqueue([new File(['minutes'], 'minutes.txt', { type: 'text/plain' })], null);
    await until(() => page.demo.puts.length > 0, 'a small file on its way');

    const done = page.signOut();
    expect(page.events).toContain('logout');
    await done;
  });

  it('waits two seconds, and no longer, for a DELETE that never answers', async () => {
    const page = await sending();
    page.hooks.remove = () => new Promise<void>(() => {});
    jest.useFakeTimers();

    void page.signOut();
    await settle();
    jest.advanceTimersByTime(1999);
    await settle();
    expect(page.events).toEqual([ABORT]);

    jest.advanceTimersByTime(1);
    await settle();
    expect(page.events.slice(0, 2)).toEqual([ABORT, 'logout']);
  });

  it('a second press waits for the DELETE of the first', async () => {
    const page = await sending();
    page.hooks.remove = () => new Promise<void>(() => {});
    jest.useFakeTimers();

    void page.signOut();
    await settle();
    void page.signOut();
    await settle();
    jest.advanceTimersByTime(1999);
    await settle();
    expect(page.events).toEqual([ABORT]);

    jest.advanceTimersByTime(1);
    await settle();
    expect(page.events.slice(0, 2)).toEqual([ABORT, 'logout']);
    // The wait is not held beyond its end.
    expect(runBeforeSignOut()).toBeNull();
  });

  it('gives up a DELETE at the limit, before the logout leaves', async () => {
    const page = await sending();
    let signal: AbortSignal | undefined;
    page.hooks.remove = (req) => {
      signal = req.signal;
      return new Promise<void>(() => {});
    };
    let abortedAtLogout: boolean | undefined;
    page.hooks.logout = () => (abortedAtLogout = signal?.aborted);
    jest.useFakeTimers();

    void page.signOut();
    await settle();
    jest.advanceTimersByTime(1999);
    await settle();
    expect(signal?.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    await settle();
    expect(abortedAtLogout).toBe(true);
  });

  it('sends nothing for a start that is answered after the sign-out', async () => {
    const page = signedIn();
    let answer = () => {};
    page.demo.hooks.after = (req) =>
      START.test(req.path) ? new Promise<void>((resolve) => (answer = resolve)) : undefined;
    page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await until(() => page.demo.parts.uploads.size === 1, 'the start');
    await page.signOut();
    const asked = page.demo.requests.length;

    answer();
    await idle();
    expect(page.demo.requests.slice(asked)).toEqual([]);
  });

  it('ends a start still in flight, which a cancel alone does not', async () => {
    const page = signedIn();
    let signal: AbortSignal | undefined;
    page.demo.hooks.before = (req) => {
      if (!START.test(req.path)) return;
      signal = req.signal;
      return new Promise<void>(() => {});
    };
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await until(() => page.demo.asked('POST', START).length === 1, 'the start');
    page.queue.cancel(id);
    expect(signal?.aborted).not.toBe(true);

    await page.signOut();
    expect(signal?.aborted).toBe(true);
  });

  it('stops asking about a file cancelled while it was checked', async () => {
    const page = signedIn();
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await reaches(page.queue, id, 'checking');
    await until(() => page.demo.clock.sleeping === 1, 'the check wait');
    page.queue.cancel(id);
    await until(() => page.demo.clock.sleeping === 1, 'the DELETE answered 409');
    await page.signOut();
    const asked = page.demo.requests.length;

    page.demo.clock.advance(CHECK_POLL_MS);
    await idle();
    expect(page.demo.requests.slice(asked)).toEqual([]);
  });

  it('sends nothing for a failed row in the reset after the logout', async () => {
    const page = signedIn();
    page.demo.parts.failNextCheck = true;
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await reaches(page.queue, id, 'checking');
    await page.demo.check([...page.demo.parts.uploads.keys()][0]);
    page.queue.wake();
    expect((await reaches(page.queue, id, 'failed')).retryable).toBe(false);
    const asked = page.demo.requests.length;

    await page.signOut();
    await idle();
    expect(page.demo.requests.slice(asked)).toEqual([]);
  });

  it('sends no second DELETE for a file whose cancel is under way', async () => {
    const page = signedIn();
    page.hooks.remove = () => new Promise<void>(() => {});
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await reaches(page.queue, id, 'checking');
    page.queue.cancel(id);
    await page.signOut();

    expect(page.events).toEqual([ABORT, 'logout', 'left']);
  });

  it('deletes nothing of a file in the Drive whose preview is still being made', async () => {
    const page = signedIn();
    const file = bigFile('site-plan.png');
    // The first bytes, read to see whether it is a picture, never come.
    const slice = (start?: number, end?: number) => {
      const piece = file.slice(start, end);
      if (end === 64) piece.arrayBuffer = () => new Promise<ArrayBuffer>(() => {});
      return piece;
    };
    const { name, type, size, lastModified } = file;
    const source = { name, type, size, lastModified, slice, arrayBuffer: () => file.arrayBuffer() };
    const [id] = page.queue.enqueue([source], null);
    await reaches(page.queue, id, 'checking');
    const [upload] = [...page.demo.parts.uploads.values()];
    await page.demo.check(upload.blobId);
    page.queue.wake(upload.blobId);
    await until(() => page.queue.getSnapshot()[0]?.assetId != null, 'the file in the Drive');
    expect(page.queue.getSnapshot()[0].status).toBe('attaching');
    await page.signOut();

    expect(page.events).toEqual(['logout', 'left']);
  });

  it('asks nothing after its first DELETE once a switch has ended the queue', async () => {
    const page = signedIn();
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await reaches(page.queue, id, 'checking');
    await until(() => page.demo.clock.sleeping === 1, 'the check wait');
    const asked = page.demo.requests.length;

    resetAllStores();
    await idle();
    page.demo.clock.advance(CHECK_POLL_MS);
    await idle();
    expect(page.demo.requests.slice(asked).map((r) => r.method)).toEqual(['DELETE']);
  });

  it('adds no row for a record whose lock is granted after the sign-out', async () => {
    const before = Object.getOwnPropertyDescriptor(navigator, 'locks');
    const held = new Set<string>();
    let grant = () => {};
    const granted = new Promise<void>((resolve) => (grant = resolve));
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        async request(name: string, _options: unknown, run: (lock: object) => unknown) {
          await granted;
          held.add(name);
          try {
            return await run({ name });
          } finally {
            held.delete(name);
          }
        },
      },
    });
    try {
      const record = { blobId: 'b1', name: 'town-hall.mp4', size: 1, lastModified: null, spaceId: null };
      sessionStorage.setItem(
        'achilles:drive-upload:ada:org-1:b1',
        JSON.stringify({ ...record, partSizeBytes: 1, digests: {}, startedAt: Date.now() })
      );
      const page = signedIn();
      page.session.attach();
      await page.signOut();
      const asked = page.demo.requests.length;

      grant();
      await idle();
      expect(page.queue.getSnapshot()).toEqual([]);
      expect(page.demo.requests.slice(asked)).toEqual([]);
      expect(held.size).toBe(0);
    } finally {
      if (before) Object.defineProperty(navigator, 'locks', before);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  it('waits for the DELETE of a cancel just before it, and gives that up at the limit', async () => {
    const page = await sending();
    let signal: AbortSignal | undefined;
    page.hooks.remove = (req) => {
      signal = req.signal;
      return new Promise<void>(() => {});
    };
    let abortedAtLogout: boolean | undefined;
    page.hooks.logout = () => (abortedAtLogout = signal?.aborted);
    jest.useFakeTimers();

    page.queue.cancel(page.queue.getSnapshot()[0].id);
    void page.signOut();
    await settle();
    jest.advanceTimersByTime(1999);
    await settle();
    expect(page.events).toEqual([ABORT]);
    expect(signal?.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    await settle();
    expect(abortedAtLogout).toBe(true);
    expect(page.events.slice(0, 2)).toEqual([ABORT, 'logout']);
  });

  it('logs out as soon as the DELETE of a cancel just before it is answered', async () => {
    const page = await sending();
    let answer = () => {};
    page.hooks.remove = () => new Promise<void>((resolve) => (answer = resolve));
    jest.useFakeTimers();

    page.queue.cancel(page.queue.getSnapshot()[0].id);
    void page.signOut();
    await settle();
    jest.advanceTimersByTime(500);
    await settle();
    expect(page.events).toEqual([ABORT]);

    answer();
    await settle();
    expect(page.events).toEqual([ABORT, 'logout', 'left']);
  });

  const refused = () => Promise.reject(new ApiError({ status: 500, code: 'internal', message: 'no' }));

  for (const fails of [false, true]) {
    const outcome = fails ? 'refused' : 'answered';
    it(`two presses send one logout, ${outcome}, and end together`, async () => {
      const page = await sending();
      page.hooks.remove = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
      if (fails) page.hooks.answer = refused;
      /** Whether the page had been left when each press ended. */
      const ended: boolean[] = [];
      const press = () => page.signOut().then(() => void ended.push(page.events.includes('left')));
      await Promise.all([press(), press()]);
      await idle();

      expect(page.events).toEqual([ABORT, 'logout', 'left']);
      expect(ended).toEqual([true, true]);
    });
  }

  it('sends a new logout when pressed again after a sign-out whose logout failed', async () => {
    const page = signedIn();
    page.hooks.answer = refused;
    await page.signOut();
    await page.signOut();

    expect(page.events).toEqual(['logout', 'left', 'logout', 'left']);
  });

  it('goes on when the DELETE fails', async () => {
    const page = await sending();
    page.hooks.remove = () => Promise.reject(new ApiError({ status: 500, code: 'internal', message: 'no' }));
    await page.signOut();
    expect(page.events).toEqual([ABORT, 'logout', 'left']);
  });

  it('goes on when a store throws or its promise is rejected', async () => {
    const page = signedIn();
    const off = [
      registerBeforeSignOut(() => {
        throw new Error('broken');
      }),
      registerBeforeSignOut(() => Promise.reject(new Error('refused'))),
    ];
    try {
      await page.signOut();
    } finally {
      off.forEach((unregister) => unregister());
    }
    expect(page.events).toEqual(['logout', 'left']);
  });

  it('asks once about a file being checked, and leaves it to the server', async () => {
    const page = signedIn();
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await reaches(page.queue, id, 'checking');
    const asked = page.demo.requests.length;
    await page.signOut();

    expect(page.events).toEqual([ABORT, 'logout', 'left']);
    expect(page.demo.requests.slice(asked).map((r) => r.method)).toEqual(['DELETE']);
  });

  it('deletes the blob of a file that passed its check and is not yet in the Drive', async () => {
    const page = signedIn();
    const deletes = page.demo.hooks.before!;
    page.demo.hooks.before = async (req) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/files') await new Promise(() => {});
      await deletes(req);
    };
    const [id] = page.queue.enqueue([bigFile('town-hall.mp4')], null);
    await reaches(page.queue, id, 'checking');
    const [upload] = [...page.demo.parts.uploads.values()];
    await page.demo.check(upload.blobId);
    page.queue.wake(upload.blobId);
    await reaches(page.queue, id, 'attaching');
    await page.signOut();

    expect(page.events).toEqual(['DELETE /v1/blobs/:id', 'logout', 'left']);
  });
});
