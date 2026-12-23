import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../../api/http';
import type { UploadSource } from '../../../../api/clients/blobs';
import { DriveUploadQueue, type UploadItem } from '../useDriveUploads';

export const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 1, 2, 3, 4]);
export const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\nqueue bytes\n');

export function source(name: string, bytes: Uint8Array, type: string): UploadSource {
  return {
    name,
    type,
    size: bytes.byteLength,
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(0) as ArrayBuffer),
  };
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  rawBody?: { contentType: string };
}

export class FakeTransport implements Transport {
  calls: RecordedCall[] = [];
  inits = 0;
  assetsCreated = 0;
  attachAttempts: string[] = [];
  deletes: string[] = [];
  failInitWith: ApiError | null = null;
  attachFailures = 0;
  completeFailures = 0;
  failThumbnail = false;
  /** Errors the next thumbnail PUTs throw, one per try, before `failThumbnail` is consulted. */
  thumbnailFailures: ApiError[] = [];
  deleteFailures = 0;
  deleteMissing = false;
  /** When set, a DELETE waits here; an abort of its signal rejects it. */
  deleteGate: Promise<void> | null = null;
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
      this.assetsCreated += 1;
      const n = this.assetsCreated;
      return { id: `asset-${n}`, kind: 'file', currentVersion: { id: `version-${n}`, versionNumber: 1 } } as T;
    }
    if (req.method === 'DELETE' && req.path.startsWith('/v1/blobs/')) {
      this.deletes.push(req.path.split('/')[3]);
      if (this.deleteGate) {
        const aborted = new Promise<never>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
        await Promise.race([this.deleteGate, aborted]);
      }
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
    if (req.method === 'PUT' && req.path.split('?')[0].endsWith('/thumbnail')) {
      if (this.thumbnailGate) await this.thumbnailGate;
      const failure = this.thumbnailFailures.shift();
      if (failure) throw failure;
      if (this.failThumbnail) {
        throw new ApiError({ status: 500, code: 'internal', message: 'no thumbnail' });
      }
      return { id: 'asset-1' } as T;
    }
    throw new Error(`unexpected request ${req.method} ${req.path}`);
  }
}

export class FakeExternal {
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
export class HeldXhr {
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

export const SETTLED: ReadonlySet<UploadItem['status']> = new Set(['done', 'failed', 'cancelled']);

/** Waits for `status`; settling in another state ends the wait at once, so a broken rule fails by name, not by timeout. */
export async function waitFor(queue: DriveUploadQueue, id: string, status: UploadItem['status']): Promise<UploadItem> {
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

export function harness() {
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
