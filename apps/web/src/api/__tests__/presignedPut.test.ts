import { afterEach, describe, expect, it } from 'bun:test';
import { ApiError } from '../errors';
import { createFetchTransport, type FetchLike } from '../http';
import { putBytesWithProgress } from '../clients/presignedPut';
import type { UploadTarget } from '../clients/blobs';

const uploadFor = (url: string): UploadTarget => ({
  method: 'PUT',
  url,
  headers: [{ name: 'Content-Type', value: 'text/plain' }],
  expiresAt: '2999-01-01T00:00:00.000Z',
});

class FakeXhr {
  static last: FakeXhr | null = null;
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 200;
  aborted = false;
  headersSent: Record<string, string> = {};
  opened: { method: string; url: string } | null = null;
  hang = false;

  open(method: string, url: string): void {
    this.opened = { method, url };
  }
  setRequestHeader(name: string, value: string): void {
    this.headersSent[name] = value;
  }
  send(): void {
    FakeXhr.last = this;
    if (this.hang) return;
    this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
    this.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 });
    this.onload?.();
  }
  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }
}

const realXhr = globalThis.XMLHttpRequest;

afterEach(() => {
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = realXhr;
});

describe('putBytesWithProgress', () => {
  it('reports XHR upload progress for a real URL and sends exactly the signed headers', async () => {
    (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
    const external: FetchLike = () => Promise.reject(new Error('external must not be used for a real URL'));
    const fractions: number[] = [];

    await putBytesWithProgress(external, uploadFor('https://s3.example.com/put'), new Uint8Array(100).buffer, {
      onProgress: (fraction) => fractions.push(fraction),
    });

    expect(fractions).toEqual([0.5, 1]);
    expect(FakeXhr.last?.opened).toEqual({ method: 'PUT', url: 'https://s3.example.com/put' });
    expect(FakeXhr.last?.headersSent).toEqual({ 'Content-Type': 'text/plain' });
  });

  it('aborts the XHR when the signal fires', async () => {
    (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = class extends FakeXhr {
      send(): void {
        FakeXhr.last = this;
        this.hang = true;
      }
    };
    const controller = new AbortController();
    const promise = putBytesWithProgress(
      () => Promise.reject(new Error('unused')),
      uploadFor('https://s3.example.com/put'),
      new Uint8Array(10).buffer,
      { signal: controller.signal }
    );
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeXhr.last?.aborted).toBe(true);
  });

  it('maps a refused real PUT to upstream_failed', async () => {
    (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = class extends FakeXhr {
      send(): void {
        FakeXhr.last = this;
        this.status = 403;
        this.onload?.();
      }
    };
    const failure = await putBytesWithProgress(
      () => Promise.reject(new Error('unused')),
      uploadFor('https://s3.example.com/put'),
      new ArrayBuffer(1)
    ).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe('upstream_failed');
  });

  it('refuses a same-origin upload URL without opening an XHR, and allows a cross-origin one', async () => {
    (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
    const realLocation = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = {
      origin: 'https://app.example.com',
      href: 'https://app.example.com/drive',
    };
    try {
      FakeXhr.last = null;
      for (const url of ['https://app.example.com/put', '/put']) {
        const failure = await putBytesWithProgress(
          () => Promise.reject(new Error('unused')),
          uploadFor(url),
          new ArrayBuffer(1)
        ).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(ApiError);
        expect((failure as ApiError).code).toBe('upstream_failed');
      }
      expect(FakeXhr.last).toBeNull();

      await putBytesWithProgress(
        () => Promise.reject(new Error('unused')),
        uploadFor('https://s3.example.com/put'),
        new ArrayBuffer(1)
      );
      expect(FakeXhr.last?.opened.url).toBe('https://s3.example.com/put');
    } finally {
      (globalThis as { location?: unknown }).location = realLocation;
    }
  });

  it('sends a demo URL through external and reports 0 then 1', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const external: FetchLike = (url, init) => {
      seen.push({ url, init });
      return Promise.resolve(new Response(null, { status: 200 }));
    };
    const fractions: number[] = [];

    await putBytesWithProgress(
      external,
      uploadFor('https://blobs.demo.invalid/demo-uploads/blob-1?token=x'),
      new ArrayBuffer(3),
      { onProgress: (fraction) => fractions.push(fraction) }
    );

    expect(fractions).toEqual([0, 1]);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain('blobs.demo.invalid');
    expect(seen[0].init?.method).toBe('PUT');
  });
});

describe('raw body transport', () => {
  it('sends the bytes with the given Content-Type and no JSON header', async () => {
    const calls: RequestInit[] = [];
    const transport = createFetchTransport({
      fetch: (_input, init) => {
        calls.push(init ?? {});
        return Promise.resolve(Response.json({ ok: true }));
      },
      baseUrl: '',
    });
    const blob = new Blob(['webp-bytes'], { type: 'image/webp' });

    await transport.request({
      method: 'PUT',
      path: '/v1/workspace/assets/asset-1/thumbnail',
      rawBody: { body: blob, contentType: 'image/webp' },
    });

    const headers = new Headers(calls[0].headers);
    expect(headers.get('Content-Type')).toBe('image/webp');
    expect(calls[0].body).toBe(blob);
  });
});
