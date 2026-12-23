import { afterEach, describe, expect, test } from 'bun:test';
import { ApiError } from '../../errors';
import { createFetchTransport, type FetchLike } from '../../http';
import {
  abortMultipartUpload,
  completeMultipartUpload,
  getMultipartUpload,
  getPartUrls,
  putPart,
  startMultipartUpload,
} from '../multipartUploads';

const REAL_URL = 'https://s3.example.com/part';
const DEMO_URL = 'https://blobs.demo.invalid/demo-parts/b/1?token=t';
const noExternal: FetchLike = () => Promise.reject(new Error('external must not be used for a real URL'));

class FakeXhr {
  static last: FakeXhr | null = null;
  static answer: { status: number; etag: string | null } | 'network' | 'hang' = { status: 200, etag: '"abc"' };
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  aborted = false;
  headersSent: Record<string, string> = {};
  opened: { method: string; url: string } | null = null;
  sent: Blob | null = null;

  open(method: string, url: string): void {
    this.opened = { method, url };
  }
  setRequestHeader(name: string, value: string): void {
    this.headersSent[name] = value;
  }
  getResponseHeader(name: string): string | null {
    if (FakeXhr.answer === 'network' || FakeXhr.answer === 'hang' || name !== 'ETag') return null;
    return FakeXhr.answer.etag;
  }
  send(body: Blob): void {
    FakeXhr.last = this;
    this.sent = body;
    if (FakeXhr.answer === 'hang') return;
    if (FakeXhr.answer === 'network') {
      this.onerror?.();
      return;
    }
    this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
    this.status = FakeXhr.answer.status;
    this.onload?.();
  }
  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }
}

const realXhr = globalThis.XMLHttpRequest;

function useXhr(answer: typeof FakeXhr.answer): void {
  FakeXhr.last = null;
  FakeXhr.answer = answer;
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
}

afterEach(() => {
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = realXhr;
});

async function failureOf(promise: Promise<unknown>): Promise<ApiError> {
  const failure = await promise.then(
    () => null,
    (err: unknown) => err
  );
  expect(failure).toBeInstanceOf(ApiError);
  return failure as ApiError;
}

describe('putPart', () => {
  test('returns the ETag, sends no header of its own and drops a type the URL was not signed with', async () => {
    useXhr({ status: 200, etag: '"abc"' });
    const fractions: number[] = [];

    const etag = await putPart(noExternal, REAL_URL, new Blob(['part'], { type: 'text/plain' }), {
      onProgress: (fraction) => fractions.push(fraction),
    });

    expect(etag).toBe('"abc"');
    expect(FakeXhr.last?.opened).toEqual({ method: 'PUT', url: REAL_URL });
    expect(FakeXhr.last?.headersSent).toEqual({});
    expect(FakeXhr.last?.sent?.type).toBe('');
    expect(await FakeXhr.last!.sent!.text()).toBe('part');
    expect(fractions).toEqual([0.5, 1]);
  });

  test('putPart_tells_a_lost_connection_from_a_refusal', async () => {
    useXhr('network');
    const lost = await failureOf(putPart(noExternal, REAL_URL, new Blob(['part'])));
    expect(lost.status).toBe(0);

    useXhr({ status: 403, etag: null });
    const refused = await failureOf(putPart(noExternal, REAL_URL, new Blob(['part'])));
    expect(refused.status).toBe(403);
    expect(refused.code).toBe('upstream_failed');

    const lostDemo = await failureOf(
      putPart(() => Promise.reject(new TypeError('Failed to fetch')), DEMO_URL, new Blob(['part']))
    );
    expect(lostDemo.status).toBe(0);

    const refusedDemo = await failureOf(
      putPart(() => Promise.resolve(new Response(null, { status: 403 })), DEMO_URL, new Blob(['part']))
    );
    expect(refusedDemo.status).toBe(403);
  });

  test('an answer without an ETag is an error', async () => {
    useXhr({ status: 200, etag: null });
    expect((await failureOf(putPart(noExternal, REAL_URL, new Blob(['part'])))).status).toBe(200);
    await failureOf(putPart(() => Promise.resolve(new Response(null)), DEMO_URL, new Blob(['part'])));
  });

  test('aborting rejects with an AbortError, before the PUT and during it', async () => {
    useXhr('hang');
    const controller = new AbortController();
    const promise = putPart(noExternal, REAL_URL, new Blob(['part']), { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeXhr.last?.aborted).toBe(true);

    FakeXhr.last = null;
    await expect(
      putPart(noExternal, REAL_URL, new Blob(['part']), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeXhr.last === null).toBe(true);
  });

  test('refuses a same-origin URL without opening an XHR', async () => {
    useXhr({ status: 200, etag: '"abc"' });
    const realLocation = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = {
      origin: 'https://app.example.com',
      href: 'https://app.example.com/drive',
    };
    try {
      for (const url of ['https://app.example.com/part', '/part']) {
        expect((await failureOf(putPart(noExternal, url, new Blob(['part'])))).code).toBe('upstream_failed');
      }
      expect(FakeXhr.last === null).toBe(true);
    } finally {
      (globalThis as { location?: unknown }).location = realLocation;
    }
  });
});

describe('multipart client', () => {
  const upload = { blobId: 'b', state: 'completing' };

  function recording(status: number, body: unknown) {
    const seen: { url: string; method?: string; body?: string; signal?: AbortSignal | null }[] = [];
    const t = createFetchTransport({
      baseUrl: '',
      fetch: (url, init) => {
        seen.push({ url, method: init?.method, body: init?.body as string | undefined, signal: init?.signal });
        const json = status === 204 ? null : JSON.stringify(body);
        return Promise.resolve(new Response(json, { status }));
      },
    });
    return { t, seen };
  }

  test('each call names its route and passes its signal', async () => {
    const signal = new AbortController().signal;
    const { t, seen } = recording(200, { upload });

    await startMultipartUpload(t, { filename: 'a.mp4', contentType: 'video/mp4', sizeBytes: 9 }, signal);
    await getPartUrls(t, 'b', [1, 2], signal);
    await getMultipartUpload(t, 'b', signal);
    const gone = recording(204, null);
    await abortMultipartUpload(gone.t, 'b', signal);

    expect([...seen, ...gone.seen].map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /v1/workspace/uploads/multipart',
      'POST /v1/blobs/multipart/b/parts',
      'GET /v1/blobs/multipart/b',
      'DELETE /v1/blobs/multipart/b',
    ]);
    expect(seen[1].body).toBe('{"partNumbers":[1,2]}');
    expect([...seen, ...gone.seen].every((r) => r.signal === signal)).toBe(true);
  });

  test('complete accepts both 200 and 202', async () => {
    for (const status of [200, 202]) {
      const { t, seen } = recording(status, { upload });
      const answer = await completeMultipartUpload(t, 'b', [{ partNumber: 1, etag: '"e"' }]);
      expect(answer.upload.blobId).toBe('b');
      expect(seen[0].url).toBe('/v1/blobs/multipart/b/complete');
      expect(seen[0].body).toBe('{"parts":[{"partNumber":1,"etag":"\\"e\\""}]}');
    }
  });
});
