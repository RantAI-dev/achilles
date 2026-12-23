// Sign-out and large uploads: the server is told while the session still stands, once per upload,
// and nothing keeps the person signed in.
import '@testing-library/react';
import { afterEach, describe, expect, it, jest } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { ApiError } from '../../api/errors';
import type { AppRuntime } from '../../api/runtime';
import {
  bigFile,
  demoUploads,
  hang,
  LIMITS,
  reaches,
  until,
} from '../../modules/workspace/uploads/__tests__/multipartHarness';
import { driveUploadSession } from '../../modules/workspace/uploads/driveUploadStore';
import { registerBeforeSignOut } from '../../store/beforeSignOut';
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
  sessionStorage.clear();
});

/** The signed-in shell beside a Drive queue. `events` says what left the page, in order. */
function signedIn() {
  const events: string[] = [];
  const demo = demoUploads();
  const hooks: { remove?: () => Promise<void> } = {};
  demo.hooks.before = async (req) => {
    if (req.method !== 'DELETE') return;
    events.push(`DELETE ${req.path.replace(/[^/]+$/, ':id')}`);
    await hooks.remove?.();
  };
  const door = { transport: demo.transport, external: demo.external };
  const session = driveUploadSession(
    { epoch: 1, userId: 'ada', orgId: 'org-1' },
    { ...door, versionDoor: door, queryClient: new QueryClient() }
  );
  session.limits = LIMITS;

  const runtime = {
    router: { auth: { request: async () => void events.push('logout') } },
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
  return { demo, queue: session.queue, events, hooks, signOut: () => signOut() };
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
