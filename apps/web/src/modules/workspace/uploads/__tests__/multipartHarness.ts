// The queue against the demo server's uploads in parts, on a clock the test moves. The check is
// stepped by hand, and every part PUT can be held, lost or refused.
import { createAbortError, type UploadSource } from '../../../../api/clients/blobs';
import { createFetchTransport, type FetchLike, type Transport, type TransportRequest } from '../../../../api/http';
import type { UploadLimits } from '../../../../api/uploadLimits';
import { advanceCheck } from '../../../../demo/multipartVerify';
import { DemoStore } from '../../../../demo/store';
import { createDemoFetchWithStore } from '../../../../demo/transport';
import { sessionResumeRecords } from '../resumeRecords';
import { DriveUploadQueue, type UploadItem } from '../useDriveUploads';
import type { UploadClock } from '../uploadWaits';

export const MIB = 1024 * 1024;
export const LIMITS: UploadLimits = { maxBytes: 25 * MIB, storageConfigured: true, multipartMaxBytes: 1024 * MIB };

/** Bun has no sessionStorage: installs one in memory and answers how to take it out again. */
export function installMemorySessionStorage(): () => void {
  const held = new Map<string, string>();
  const storage = {
    get length() {
      return held.size;
    },
    key: (i: number) => [...held.keys()][i] ?? null,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
    clear: () => held.clear(),
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  return () => {
    if (before) Object.defineProperty(globalThis, 'sessionStorage', before);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  };
}

export class ManualClock implements UploadClock {
  private time = Date.now();
  private sleepers = new Set<{ due: number; wake: () => void }>();
  /** Every wait asked for, in milliseconds. */
  waits: number[] = [];

  now(): number {
    return this.time;
  }

  get sleeping(): number {
    return this.sleepers.size;
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    this.waits.push(ms);
    return new Promise((resolve, reject) => {
      const sleeper = { due: this.time + ms, wake: resolve };
      this.sleepers.add(sleeper);
      signal.addEventListener('abort', () => {
        this.sleepers.delete(sleeper);
        reject(createAbortError());
      });
    });
  }

  advance(ms: number): void {
    this.time += ms;
    for (const sleeper of [...this.sleepers]) {
      if (sleeper.due > this.time) continue;
      this.sleepers.delete(sleeper);
      sleeper.wake();
    }
  }
}

/** A file of `mib` MiB whose every MiB differs, so no two parts are alike. */
export function bigFile(name: string, mib = 17, seed = 1): File {
  const bytes = new Uint8Array(mib * MIB).fill(seed);
  for (let i = 0; i < mib; i += 1) bytes[i * MIB] = i;
  return new File([bytes], name, { type: 'application/octet-stream', lastModified: 1_700_000_000_000 });
}

/** The file as a source that notes each read, and refuses a read of the whole file. */
export function watched(file: File): { source: UploadSource; reads: number[]; most: () => number } {
  const reads: number[] = [];
  let open = 0;
  let most = 0;
  const source: UploadSource = {
    name: file.name,
    type: file.type,
    size: file.size,
    lastModified: file.lastModified,
    arrayBuffer: () => Promise.reject(new Error('the whole file was read')),
    slice: (start, end) => {
      const slice = file.slice(start, end);
      const read = slice.arrayBuffer.bind(slice);
      slice.arrayBuffer = async () => {
        reads.push(slice.size);
        most = Math.max(most, (open += 1));
        try {
          return await read();
        } finally {
          open -= 1;
        }
      };
      return slice;
    },
  };
  return { source, reads, most: () => most };
}

type Put = (partNumber: number, init: RequestInit, forward: () => Promise<Response>) => Promise<Response>;

/** A PUT that stays open until its upload is aborted. */
export function hang(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(createAbortError()));
  });
}

const queues: DriveUploadQueue[] = [];

/** Ends every queue a test left running, so its hashing does not slow the next one. */
export function dropQueues(): void {
  for (const queue of queues.splice(0)) queue.drop();
}

export function demoUploads() {
  const store = new DemoStore();
  const demo = createDemoFetchWithStore(store);
  const parts = store.workspaceFiles.multipart;
  parts.stepMs = 1_000_000;
  const clock = new ManualClock();
  const requests: TransportRequest[] = [];
  const hooks: {
    put?: Put;
    before?: (req: TransportRequest) => void | Promise<void>;
    after?: (req: TransportRequest) => void | Promise<void>;
  } = {};
  /** The part number of every PUT that was tried. */
  const puts: number[] = [];
  const counts = { attached: 0, cancelled: 0 };

  const base = createFetchTransport({ fetch: demo, baseUrl: '' });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      await hooks.before?.(req);
      const answer = await base.request<T>(req);
      await hooks.after?.(req);
      return answer;
    },
  };
  const external: FetchLike = (url, init = {}) => {
    const partNumber = Number(/demo-parts\/[^/]+\/(\d+)/.exec(url)?.[1]);
    puts.push(partNumber);
    // A copy of the body, so the server's own read does not count as the page's.
    const forward = () => demo(url, { ...init, body: new Blob([init.body as Blob]) });
    return hooks.put ? hooks.put(partNumber, init, forward) : forward();
  };
  const records = sessionResumeRecords('me', 'org');
  const queue = (limits: UploadLimits = LIMITS) => {
    const made = new DriveUploadQueue({
      transport,
      external,
      records,
      clock,
      getUploadLimits: () => limits,
      onAttached: () => (counts.attached += 1),
      onBlobCancelled: () => (counts.cancelled += 1),
    });
    queues.push(made);
    return made;
  };

  const asked = (method: string, path: RegExp) => requests.filter((r) => r.method === method && path.test(r.path));
  return {
    store,
    parts,
    transport,
    external,
    clock,
    requests,
    asked,
    hooks,
    puts,
    counts,
    records,
    queue,
    /** Both steps of one blob's check. */
    async check(blobId: string) {
      await advanceCheck(store, blobId, false);
      await advanceCheck(store, blobId, false);
    },
  };
}

export function row(queue: DriveUploadQueue, id: string): UploadItem {
  const item = queue.getSnapshot().find((u) => u.id === id);
  if (!item) throw new Error(`no row ${id}: ${JSON.stringify(queue.getSnapshot())}`);
  return item;
}

export async function until(done: () => boolean, what: string | (() => unknown) = 'the condition'): Promise<void> {
  for (let i = 0; i < 1500; i += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`never happened: ${typeof what === 'string' ? what : JSON.stringify(what())}`);
}

/** Waits for a row to reach `status`, naming the row when it does not. */
export async function reaches(queue: DriveUploadQueue, id: string, status: UploadItem['status']): Promise<UploadItem> {
  await until(
    () => queue.getSnapshot().some((u) => u.id === id && u.status === status),
    () => ({ wanted: status, rows: queue.getSnapshot() })
  );
  return row(queue, id);
}
