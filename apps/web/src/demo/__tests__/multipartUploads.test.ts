// Door 1's uploads in parts, driven through the web client the screens will use. The contract
// store (`browserSession: false`) has no timer: the background check is stepped by the test clock.
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import {
  abortMultipartUpload,
  completeMultipartUpload,
  getMultipartUpload,
  getPartUrls,
  putPart,
  startMultipartUpload,
  type CompletedPart,
  type MultipartUpload,
} from '../../api/clients/multipartUploads';
import { ApiError } from '../../api/errors';
import { createFetchTransport, type Transport } from '../../api/http';
import externalFixture from '../fixtures/external.json';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { MAX_SIZE_BYTES } from '../handlers/blobs';
import { MAX_MULTIPART_BYTES, PART_SIZE_BYTES } from '../multipartStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ORG = orgFixture.id;
const [ME, COLLEAGUE] = usersFixture.filter((u) => u.orgRole !== 'guest');
const GUEST = usersFixture.find((u) => u.orgRole === 'guest');
const OUTSIDER = externalFixture.users[0];
const HOUR = 3600 * 1000;
const SLOW = 30_000;

afterEach(() => {
  setSystemTime();
});

async function setup(options: { browserSession?: boolean } = {}) {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: options.browserSession ?? false });

  const cookieOf = async (email: string): Promise<string> => {
    const res = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'anything' }),
    });
    expect(res.status).toBe(200);
    return res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='))!.split(';')[0];
  };
  const cookie = await cookieOf(ME.email);

  /** A request as `who`, with a raw body so a malformed one can be sent. */
  const raw = (method: string, path: string, body?: string, who = cookie) =>
    fetch(path, {
      method,
      headers: { cookie: who, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body,
    });
  const send = (method: string, path: string, body?: unknown, who = cookie) =>
    raw(method, path, body === undefined ? undefined : JSON.stringify(body), who);
  const transportOf = (who: string): Transport =>
    createFetchTransport({
      baseUrl: '',
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', who);
        return fetch(url, { ...init, headers });
      },
    });
  const t = transportOf(cookie);
  /** One step of each pending background check. */
  const step = () => store.contractFixtures().advanceScheduledJobs({ orgId: ORG, kind: 'blobs.verify' });
  const check = async () => {
    await step();
    await step();
  };

  return { store, fetch, cookie, cookieOf, raw, send, t, transportOf, step, check };
}
type Demo = Awaited<ReturnType<typeof setup>>;

/** `size` bytes that start with `head` and never repeat on a part border. */
function fileBytes(size: number, head: number[] = []): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 251;
  bytes.set(head);
  return bytes;
}

const MP4_HEAD = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d];

async function start(demo: Demo, sizeBytes: number, filename = 'film.mp4', contentType = 'video/mp4') {
  return (await startMultipartUpload(demo.t, { filename, contentType, sizeBytes })).upload;
}

async function sendPart(demo: Demo, upload: MultipartUpload, partNumber: number, content: Blob): Promise<CompletedPart> {
  const [part] = (await getPartUrls(demo.t, upload.blobId, [partNumber])).parts;
  const from = (partNumber - 1) * upload.partSizeBytes;
  const etag = await putPart(demo.fetch, part.url, content.slice(from, from + part.sizeBytes));
  return { partNumber, etag };
}

async function sendAll(demo: Demo, upload: MultipartUpload, content: Blob): Promise<CompletedPart[]> {
  const parts: CompletedPart[] = [];
  for (let n = 1; n <= upload.partCount; n += 1) parts.push(await sendPart(demo, upload, n, content));
  return parts;
}

/** Start, send every part and complete: an upload in `completing`. */
async function completed(demo: Demo, content: Uint8Array<ArrayBuffer> = fileBytes(64)) {
  const upload = await start(demo, content.byteLength);
  const parts = await sendAll(demo, upload, new Blob([content]));
  await completeMultipartUpload(demo.t, upload.blobId, parts);
  return { id: upload.blobId, parts };
}

async function stateOf(demo: Demo, id: string): Promise<string> {
  return (await getMultipartUpload(demo.t, id)).upload.state;
}

async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  const failure = await promise.then(
    () => null,
    (err: unknown) => err
  );
  expect(failure).toBeInstanceOf(ApiError);
  const { status, code } = failure as ApiError;
  return { status, code };
}

async function answer(res: Response): Promise<{ status: number; code: string }> {
  return { status: res.status, code: ((await res.json()) as { error: { code: string } }).error.code };
}

const INVALID = { status: 400, code: 'invalid_request' };
const NOT_FOUND = { status: 404, code: 'not_found' };
const CONFLICT = { status: 409, code: 'conflict' };
const QUOTA = { status: 409, code: 'workspace_storage_limit_reached' };

const used = (demo: Demo) => demo.store.workspaceFiles.usedBytes(demo.store, ORG);
const startBody = { filename: 'a.bin', contentType: 'application/octet-stream', sizeBytes: 10 };

describe('the whole path', () => {
  test('start, parts, complete, ready, attach and a ranged download over a part border', async () => {
    const demo = await setup();
    const content = fileBytes(PART_SIZE_BYTES + 100, MP4_HEAD);

    const started = await demo.send('POST', '/v1/workspace/uploads/multipart', {
      filename: 'film.mp4',
      contentType: 'video/MP4',
      sizeBytes: content.byteLength,
    });
    expect(started.status).toBe(201);
    expect(started.headers.get('cache-control')).toBe('no-store');
    const { upload } = (await started.json()) as { upload: MultipartUpload };
    expect(upload).toMatchObject({
      state: 'open',
      contentType: 'video/mp4',
      partSizeBytes: 8_388_608,
      partCount: 2,
      uploadedParts: [],
    });
    expect(Date.parse(upload.expiresAt) - Date.parse(upload.createdAt)).toBe(24 * HOUR);

    const urls = await demo.send('POST', `/v1/blobs/multipart/${upload.blobId}/parts`, { partNumbers: [2, 1] });
    expect(urls.status).toBe(200);
    expect(urls.headers.get('cache-control')).toBe('no-store');
    const { parts: targets } = (await urls.json()) as { parts: { partNumber: number; sizeBytes: number }[] };
    expect(targets.map((p) => [p.partNumber, p.sizeBytes])).toEqual([
      [2, 100],
      [1, PART_SIZE_BYTES],
    ]);

    const parts = await sendAll(demo, upload, new Blob([content]));
    const open = await demo.send('GET', `/v1/blobs/multipart/${upload.blobId}`);
    expect(open.headers.get('cache-control')).toBe('no-store');
    expect(((await open.json()) as { upload: MultipartUpload }).upload.uploadedParts).toEqual(
      parts.map((p, i) => ({ ...p, sizeBytes: i === 0 ? PART_SIZE_BYTES : 100 }))
    );

    const done = await completeMultipartUpload(demo.t, upload.blobId, parts);
    expect(done.upload.state).toBe('completing');
    expect(done.upload.uploadedParts).toEqual([]);
    expect(await demo.step()).toEqual({ processed: 1, succeeded: 1, failed: 0, retried: 0 });
    expect(await stateOf(demo, upload.blobId)).toBe('verifying');
    await demo.step();
    expect(await stateOf(demo, upload.blobId)).toBe('ready');
    expect(demo.store.chat.blobs.get(upload.blobId)?.detectedType).toBe('video/mp4');

    const attached = await demo.send('POST', '/v1/workspace/files', { blobId: upload.blobId });
    expect(attached.status).toBe(201);
    const asset = (await attached.json()) as { id: string };
    const download = await demo.send('GET', `/v1/workspace/assets/${asset.id}/download?disposition=inline`);
    const { url } = (await download.json()) as { url: string };

    const from = PART_SIZE_BYTES - 8;
    const to = PART_SIZE_BYTES + 7;
    const ranged = await demo.fetch(url, { headers: { Range: `bytes=${from}-${to}` } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(`bytes ${from}-${to}/${content.byteLength}`);
    expect(ranged.headers.get('content-length')).toBe('16');
    expect(ranged.headers.get('content-type')).toBe('video/mp4');
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(content.slice(from, to + 1));

    const whole = await demo.fetch(url);
    expect(whole.status).toBe(200);
    const received = new Uint8Array(await whole.arrayBuffer());
    expect(received.byteLength).toBe(content.byteLength);
    expect(Buffer.from(received).equals(Buffer.from(content))).toBe(true);
  }, SLOW);

  test('an image sent in parts registers on a document with its dimensions', async () => {
    const demo = await setup();
    const png = [
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0, 40, 0, 0, 0, 30, 8, 2, 0, 0, 0,
    ];
    const content = fileBytes(64, png);
    const upload = await start(demo, content.byteLength, 'shot.png', 'image/png');
    await completeMultipartUpload(demo.t, upload.blobId, await sendAll(demo, upload, new Blob([content])));
    await demo.check();
    const doc = (await (await demo.send('POST', '/v1/workspace/assets', { kind: 'base', title: 'Notes' })).json()) as {
      id: string;
    };
    demo.store.workspace.assets.get(doc.id)!.kind = 'doc';

    const registered = await demo.send('POST', `/v1/workspace/assets/${doc.id}/images`, { blobId: upload.blobId });

    expect(registered.status).toBe(201);
    expect(await registered.json()).toMatchObject({ width: 40, height: 30, contentType: 'image/png' });
  });

  test('a ready upload answers the single-upload routes, and cancels with DELETE', async () => {
    const demo = await setup();
    const { id, parts } = await completed(demo);
    await demo.check();

    expect((await demo.send('GET', `/v1/blobs/${id}`)).status).toBe(200);
    expect((await demo.send('POST', `/v1/blobs/${id}/complete`)).status).toBe(200);
    const issued = await demo.send('GET', `/v1/blobs/${id}/download`);
    const { download } = (await issued.json()) as { download: { url: string } };
    expect((await demo.fetch(download.url)).status).toBe(200);
    expect((await completeMultipartUpload(demo.t, id, parts)).upload.state).toBe('ready');

    expect((await demo.send('DELETE', `/v1/blobs/${id}`)).status).toBe(204);
    expect(used(demo)).toBe(0);
  });

  test('until ready, every single-upload route and the attach answer 409', async () => {
    const demo = await setup();
    const open = (await start(demo, 64)).blobId;
    const { id: completing } = await completed(demo);
    for (const id of [open, completing]) {
      expect(await answer(await demo.send('GET', `/v1/blobs/${id}`))).toEqual(CONFLICT);
      expect(await answer(await demo.send('POST', `/v1/blobs/${id}/complete`))).toEqual(CONFLICT);
      expect(await answer(await demo.send('GET', `/v1/blobs/${id}/download`))).toEqual(CONFLICT);
      expect(await answer(await demo.send('DELETE', `/v1/blobs/${id}`))).toEqual(CONFLICT);
      expect(await answer(await demo.send('POST', '/v1/workspace/files', { blobId: id }))).toEqual(CONFLICT);
    }
    expect(await stateOf(demo, open)).toBe('open');
  });

  test('a browser session runs the check on its own timer', async () => {
    const demo = await setup({ browserSession: true });
    demo.store.workspaceFiles.multipart.stepMs = 1;
    const { id } = await completed(demo);

    for (let i = 0; i < 200 && (await stateOf(demo, id)) !== 'ready'; i += 1) await Bun.sleep(5);

    expect(await stateOf(demo, id)).toBe('ready');
  });
});

describe('parts', () => {
  test('equal bytes give equal ETags, a second send replaces the first', async () => {
    const demo = await setup();
    const upload = await start(demo, 64);
    const twin = await start(demo, 64);
    const first = await sendPart(demo, upload, 1, new Blob([fileBytes(64)]));
    expect(first.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect((await sendPart(demo, twin, 1, new Blob([fileBytes(64)]))).etag).toBe(first.etag);

    const second = await sendPart(demo, upload, 1, new Blob([fileBytes(64, [9])]));

    expect(second.etag).not.toBe(first.etag);
    expect((await getMultipartUpload(demo.t, upload.blobId)).upload.uploadedParts).toEqual([
      { ...second, sizeBytes: 64 },
    ]);
    expect(await refusal(completeMultipartUpload(demo.t, upload.blobId, [first]))).toEqual(CONFLICT);
    // S3's quotes are optional in what the client sends back.
    const bare = { partNumber: 1, etag: second.etag.replaceAll('"', '') };
    expect((await completeMultipartUpload(demo.t, upload.blobId, [bare])).upload.state).toBe('completing');
  });

  test('a Blob body is kept as it is, not copied', async () => {
    const demo = await setup();
    const upload = await start(demo, 64);
    const [target] = (await getPartUrls(demo.t, upload.blobId, [1])).parts;
    const body = new Blob([fileBytes(64)]);

    const res = await demo.fetch(target.url, { method: 'PUT', body });

    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).not.toBeNull();
    expect(demo.store.workspaceFiles.multipart.uploads.get(upload.blobId)?.parts.get(1)?.blob).toBe(body);
  });

  test('the exact size and the URL’s own token are enforced', async () => {
    const demo = await setup();
    const upload = await start(demo, PART_SIZE_BYTES + 100);
    const [one, two] = (await getPartUrls(demo.t, upload.blobId, [1, 2])).parts;
    const tokenOfOne = new URL(one.url).searchParams.get('token');

    expect((await refusal(putPart(demo.fetch, two.url, new Blob([fileBytes(99)])))).status).toBe(403);
    expect((await refusal(putPart(demo.fetch, two.url, new Blob([fileBytes(101)])))).status).toBe(403);
    const crossed = two.url.replace(/token=.*/, `token=${tokenOfOne}`);
    expect((await refusal(putPart(demo.fetch, crossed, new Blob([fileBytes(100)])))).status).toBe(403);
    expect(await putPart(demo.fetch, two.url, new Blob([fileBytes(100)]))).toBeString();
  });

  test('a URL older than 900 seconds gives no readable answer, as R2 does', async () => {
    const demo = await setup();
    const upload = await start(demo, 64);
    const issued = Date.now();
    const [target] = (await getPartUrls(demo.t, upload.blobId, [1])).parts;

    setSystemTime(new Date(issued + 901 * 1000));

    expect((await refusal(putPart(demo.fetch, target.url, new Blob([fileBytes(64)])))).status).toBe(0);
  });

  test('the test controls lose one part, expire the URLs and fail one check', async () => {
    const demo = await setup();
    const { multipart } = demo.store.workspaceFiles;
    const upload = await start(demo, 64);
    const content = new Blob([fileBytes(64)]);

    multipart.refuseNextPart = true;
    expect((await refusal(sendPart(demo, upload, 1, content))).status).toBe(0);
    const part = await sendPart(demo, upload, 1, content);

    const [target] = (await getPartUrls(demo.t, upload.blobId, [1])).parts;
    multipart.expirePartUrls();
    expect((await refusal(putPart(demo.fetch, target.url, content))).status).toBe(0);

    multipart.failNextCheck = true;
    await completeMultipartUpload(demo.t, upload.blobId, [part]);
    await demo.step();
    expect(await demo.step()).toEqual({ processed: 1, succeeded: 0, failed: 1, retried: 0 });
    expect(await stateOf(demo, upload.blobId)).toBe('failed');
    expect(multipart.failNextCheck).toBe(false);
  });
});

describe('refusals', () => {
  test('start: fields, Space, guest, size and no sign-in', async () => {
    const demo = await setup();
    const path = '/v1/workspace/uploads/multipart';
    const post = async (body: unknown, who?: string) => answer(await demo.send('POST', path, body, who));

    expect(await post({ ...startBody, sha256: 'a'.repeat(64) })).toEqual(INVALID);
    expect(await post({ ...startBody, assetId: ORG })).toEqual(INVALID);
    expect(await post({ ...startBody, filename: 'a/b' })).toEqual(INVALID);
    expect(await post({ ...startBody, contentType: 'video' })).toEqual(INVALID);
    expect(await post({ ...startBody, sizeBytes: 0 })).toEqual(INVALID);
    expect(await post({ ...startBody, spaceId: 'x' })).toEqual(INVALID);
    expect(await post({ ...startBody, spaceId: '00000000-0000-4000-8000-000000000009' })).toEqual(NOT_FOUND);
    const guest = await demo.cookieOf(GUEST!.email);
    expect(await post(startBody, guest)).toEqual({ status: 403, code: 'permission_denied' });
    expect(await post({ ...startBody, sizeBytes: MAX_MULTIPART_BYTES + 1 })).toEqual({
      status: 413,
      code: 'payload_too_large',
    });
    expect(await post(startBody, '')).toEqual({ status: 401, code: 'unauthenticated' });
    expect(used(demo)).toBe(0);

    const atLimit = await demo.send('POST', path, { ...startBody, sizeBytes: MAX_MULTIPART_BYTES });
    expect(atLimit.status).toBe(201);
    expect(((await atLimit.json()) as { upload: MultipartUpload }).upload.partCount).toBe(128);
  });

  test('every route needs a sign-in', async () => {
    const demo = await setup();
    const id = (await start(demo, 64)).blobId;
    const unauthenticated = { status: 401, code: 'unauthenticated' };
    for (const [method, path] of [
      ['GET', ''],
      ['DELETE', ''],
      ['POST', '/parts'],
      ['POST', '/complete'],
    ]) {
      expect(await answer(await demo.send(method, `/v1/blobs/multipart/${id}${path}`, undefined, ''))).toEqual(
        unauthenticated
      );
    }
  });

  test('another_person_gets_404 on all four routes, as for an unknown id', async () => {
    const demo = await setup();
    const id = (await start(demo, 64)).blobId;
    const unknown = '00000000-0000-4000-8000-000000000009';
    const others = [await demo.cookieOf(COLLEAGUE.email), await demo.cookieOf(OUTSIDER.email)];
    const cases: [Transport, string][] = [...others.map((c): [Transport, string] => [demo.transportOf(c), id]), [demo.t, unknown]];

    for (const [t, blobId] of cases) {
      expect(await refusal(getMultipartUpload(t, blobId))).toEqual(NOT_FOUND);
      expect(await refusal(getPartUrls(t, blobId, [1]))).toEqual(NOT_FOUND);
      expect(await refusal(completeMultipartUpload(t, blobId, [{ partNumber: 1, etag: 'a' }]))).toEqual(NOT_FOUND);
      expect(await refusal(abortMultipartUpload(t, blobId))).toEqual(NOT_FOUND);
    }
    expect(await stateOf(demo, id)).toBe('open');
  });

  test('parts: 1 to 100 different numbers in range, in a body of 16 KiB', async () => {
    const demo = await setup();
    const id = (await start(demo, 101 * PART_SIZE_BYTES)).blobId;
    const path = `/v1/blobs/multipart/${id}/parts`;
    const many = Array.from({ length: 101 }, (_, i) => i + 1);

    for (const partNumbers of [[], many, [1, 1], [0], [102], [1.5], ['1'], 1]) {
      expect(await answer(await demo.send('POST', path, { partNumbers }))).toEqual(INVALID);
    }
    expect(await answer(await demo.send('POST', path, { partNumbers: [1], extra: true }))).toEqual(INVALID);
    expect((await demo.send('POST', path, { partNumbers: many.slice(0, 100) })).status).toBe(200);
    expect(await answer(await demo.raw('POST', path, ' '.repeat(16 * 1024 + 1)))).toEqual({
      status: 413,
      code: 'payload_too_large',
    });
  });

  test('complete: every number in order, ETag syntax, and a body of 128 KiB', async () => {
    const demo = await setup();
    const upload = await start(demo, PART_SIZE_BYTES + 100);
    const path = `/v1/blobs/multipart/${upload.blobId}/complete`;
    const part = (partNumber: number, etag = '"ab"') => ({ partNumber, etag });

    for (const parts of [
      [],
      [part(1)],
      [part(2), part(1)],
      [part(1), part(2), part(3)],
      [part(1), part(2, 'xyz')],
      [part(1), part(2, '')],
      [part(1), part(2, '"')],
      [part(1), part(2, '---')],
      [part(1), part(2, '"ab')],
      [part(1), part(2, 'a'.repeat(129))],
      [part(1), { ...part(2), extra: 1 }],
    ]) {
      expect(await answer(await demo.send('POST', path, { parts }))).toEqual(INVALID);
    }
    const body = JSON.stringify({ parts: [part(1), part(2)] });
    // Past the 16 KiB of the other routes, yet read: nothing is uploaded, so it conflicts.
    expect(await answer(await demo.raw('POST', path, body + ' '.repeat(100 * 1024)))).toEqual(CONFLICT);
    expect(await answer(await demo.raw('POST', path, body + ' '.repeat(128 * 1024)))).toEqual({
      status: 413,
      code: 'payload_too_large',
    });
  });

  test('complete: a missing part, another ETag and an expired upload conflict', async () => {
    const demo = await setup();
    const content = new Blob([fileBytes(PART_SIZE_BYTES + 100)]);
    const startedAt = Date.now();
    const upload = await start(demo, content.size);
    const one = await sendPart(demo, upload, 1, content);
    const missing = [one, { partNumber: 2, etag: one.etag }];
    expect(await refusal(completeMultipartUpload(demo.t, upload.blobId, missing))).toEqual(CONFLICT);

    const two = await sendPart(demo, upload, 2, content);
    expect(await refusal(completeMultipartUpload(demo.t, upload.blobId, [one, { ...two, etag: one.etag }]))).toEqual(
      CONFLICT
    );

    setSystemTime(new Date(startedAt + 25 * HOUR));
    expect(await refusal(completeMultipartUpload(demo.t, upload.blobId, [one, two]))).toEqual(CONFLICT);
    expect(await refusal(getPartUrls(demo.t, upload.blobId, [1]))).toEqual(CONFLICT);
    expect(await stateOf(demo, upload.blobId)).toBe('open');
    await abortMultipartUpload(demo.t, upload.blobId);
    expect(await stateOf(demo, upload.blobId)).toBe('aborted');
  });

  test('no part URLs once the upload left open', async () => {
    const demo = await setup();
    const { id } = await completed(demo);
    expect(await refusal(getPartUrls(demo.t, id, [1]))).toEqual(CONFLICT);
    await demo.check();
    expect(await refusal(getPartUrls(demo.t, id, [1]))).toEqual(CONFLICT);
  });

  test('complete_is_safe_to_repeat_in_every_state', async () => {
    const demo = await setup();
    const { id, parts } = await completed(demo);
    const again = () =>
      demo.send('POST', `/v1/blobs/multipart/${id}/complete`, { parts }).then(async (res) => {
        const { upload } = (await res.json()) as { upload: MultipartUpload };
        return [res.status, upload.state];
      });

    expect(await again()).toEqual([202, 'completing']);
    await demo.step();
    expect(await again()).toEqual([202, 'verifying']);
    await demo.step();
    expect(await again()).toEqual([200, 'ready']);
    expect(await again()).toEqual([200, 'ready']);

    demo.store.workspaceFiles.multipart.failNextCheck = true;
    const failed = await completed(demo);
    await demo.check();
    expect(await refusal(completeMultipartUpload(demo.t, failed.id, failed.parts))).toEqual(CONFLICT);

    const dropped = await start(demo, 64);
    await abortMultipartUpload(demo.t, dropped.blobId);
    expect(await refusal(completeMultipartUpload(demo.t, dropped.blobId, failed.parts))).toEqual(CONFLICT);
  });

  test('DELETE: 204 in open and again in aborted, 409 in every other state', async () => {
    const demo = await setup();
    const open = (await start(demo, 64)).blobId;
    await abortMultipartUpload(demo.t, open);
    await abortMultipartUpload(demo.t, open);

    const { id } = await completed(demo);
    expect(await refusal(abortMultipartUpload(demo.t, id))).toEqual(CONFLICT);
    await demo.step();
    expect(await refusal(abortMultipartUpload(demo.t, id))).toEqual(CONFLICT);
    await demo.step();
    expect(await refusal(abortMultipartUpload(demo.t, id))).toEqual(CONFLICT);

    demo.store.workspaceFiles.multipart.failNextCheck = true;
    const failed = await completed(demo);
    await demo.check();
    expect(await refusal(abortMultipartUpload(demo.t, failed.id))).toEqual(CONFLICT);
  });

  test('failed and aborted answer GET for 24 hours, then 404', async () => {
    const demo = await setup();
    const dropped = (await start(demo, 64)).blobId;
    await abortMultipartUpload(demo.t, dropped);
    demo.store.workspaceFiles.multipart.failNextCheck = true;
    const { id: failed } = await completed(demo);
    await demo.check();
    const closedAt = Date.now();

    setSystemTime(new Date(closedAt + 23 * HOUR));
    expect(await stateOf(demo, dropped)).toBe('aborted');
    expect(await stateOf(demo, failed)).toBe('failed');

    setSystemTime(new Date(closedAt + 25 * HOUR));
    for (const id of [dropped, failed]) {
      expect(await answer(await demo.send('GET', `/v1/blobs/${id}`))).toEqual(NOT_FOUND);
      expect(await refusal(getMultipartUpload(demo.t, id))).toEqual(NOT_FOUND);
    }
  });
});

describe('limits', () => {
  test('the_21st_open_upload_is_refused_and_expired_ones_do_not_count', async () => {
    const demo = await setup();
    const startedAt = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) ids.push((await start(demo, 1)).blobId);
    expect(await refusal(start(demo, 1))).toEqual({ status: 429, code: 'rate_limited' });

    // Another person has their own twenty.
    const colleague = demo.transportOf(await demo.cookieOf(COLLEAGUE.email));
    expect((await startMultipartUpload(colleague, startBody)).upload.state).toBe('open');

    // A completed upload is no longer open.
    const [id] = ids;
    const { upload } = await getMultipartUpload(demo.t, id);
    await completeMultipartUpload(demo.t, id, [await sendPart(demo, upload, 1, new Blob([fileBytes(1)]))]);
    await start(demo, 1);
    expect(await refusal(start(demo, 1))).toEqual({ status: 429, code: 'rate_limited' });

    setSystemTime(new Date(startedAt + 25 * HOUR));
    expect((await start(demo, 1)).state).toBe('open');
  });

  test('the quota counts from the start and comes back on abort', async () => {
    const demo = await setup();
    demo.store.workspaceFiles.orgQuotaBytes.set(ORG, 100);
    const id = (await start(demo, 80)).blobId;
    expect(used(demo)).toBe(80);
    expect(await refusal(start(demo, 21))).toEqual(QUOTA);

    await abortMultipartUpload(demo.t, id);

    expect(used(demo)).toBe(0);
    await start(demo, 100);
  });

  test('the quota comes back when the check fails', async () => {
    const demo = await setup();
    demo.store.workspaceFiles.multipart.failNextCheck = true;
    await completed(demo);
    expect(used(demo)).toBe(64);

    await demo.check();

    expect(used(demo)).toBe(0);
  });

  test('the quota comes back when the upload expires, and a ready one keeps another hour', async () => {
    const demo = await setup();
    demo.store.workspaceFiles.orgQuotaBytes.set(ORG, 100);
    const startedAt = Date.now();
    await start(demo, 80);
    setSystemTime(new Date(startedAt + 25 * HOUR));
    expect(used(demo)).toBe(0);
    const late = Date.now();
    const upload = await start(demo, 80);
    setSystemTime(new Date(late + 23.5 * HOUR));
    const part = await sendPart(demo, upload, 1, new Blob([fileBytes(80)]));
    await completeMultipartUpload(demo.t, upload.blobId, [part]);
    await demo.check();

    setSystemTime(new Date(late + 24.25 * HOUR));
    expect(used(demo)).toBe(80);
    setSystemTime(new Date(late + 24.75 * HOUR));
    expect(used(demo)).toBe(0);
  });

  test('Chat and the single Drive upload keep the single limit', async () => {
    const demo = await setup();
    const body = { ...startBody, sizeBytes: MAX_SIZE_BYTES + 1, sha256: 'a'.repeat(64) };
    for (const path of ['/v1/blobs', '/v1/workspace/uploads']) {
      expect(await answer(await demo.send('POST', path, body))).toEqual({ status: 413, code: 'payload_too_large' });
    }
  });
});

describe('the check', () => {
  test('the_demo_never_joins_the_parts_in_memory', async () => {
    const demo = await setup();
    const content = fileBytes(MAX_SIZE_BYTES + 1, MP4_HEAD);
    const upload = await start(demo, content.byteLength);
    const parts = await sendAll(demo, upload, new Blob([content]));

    const readBlob = Blob.prototype.arrayBuffer;
    const readResponse = Response.prototype.arrayBuffer;
    const tooBig: number[] = [];
    const blobSpy = spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function (this: Blob) {
      if (this.size > PART_SIZE_BYTES) tooBig.push(this.size);
      return readBlob.call(this);
    });
    const responseSpy = spyOn(Response.prototype, 'arrayBuffer').mockImplementation(async function (this: Response) {
      const bytes = await readResponse.call(this);
      if (bytes.byteLength > PART_SIZE_BYTES) tooBig.push(bytes.byteLength);
      return bytes;
    });
    try {
      await completeMultipartUpload(demo.t, upload.blobId, parts);
      await demo.check();
    } finally {
      blobSpy.mockRestore();
      responseSpy.mockRestore();
    }

    expect(await stateOf(demo, upload.blobId)).toBe('ready');
    expect(tooBig).toEqual([]);
    const blob = demo.store.chat.blobs.get(upload.blobId)!;
    expect(blob.finalBytes).toBeNull();
    expect(blob.finalBlob?.size).toBe(content.byteLength);
    // Too large to hash whole: the hash of the parts' hashes.
    const hashes = parts.map((p) => p.etag.replaceAll('"', '')).join('');
    expect(blob.sha256).toBe(new Bun.CryptoHasher('sha256').update(hashes).digest('hex'));
  }, SLOW);

  test('a file within the single limit keeps the hash of its bytes', async () => {
    const demo = await setup();
    const content = fileBytes(PART_SIZE_BYTES + 100);
    const { id } = await completed(demo, content);
    await demo.check();
    expect(demo.store.chat.blobs.get(id)?.sha256).toBe(new Bun.CryptoHasher('sha256').update(content).digest('hex'));
  }, SLOW);

  test('only_the_uploader_hears_about_the_check', async () => {
    const demo = await setup();
    const heard = new Map<string, unknown[]>();
    for (const person of [ME, COLLEAGUE]) {
      const frames: unknown[] = [];
      heard.set(person.id, frames);
      demo.store.eventBus.subscribeUser(ORG, person.id, (frame) => frames.push(frame));
    }
    const good = await completed(demo);
    await demo.check();
    demo.store.workspaceFiles.multipart.failNextCheck = true;
    const bad = await completed(demo);
    await demo.check();

    const frame = (type: string, blobId: string) => ({
      type: 'event',
      event: { id: expect.any(String), type, occurredAt: expect.any(String), tenantId: ORG, data: { blobId } },
    });
    expect(heard.get(ME.id)).toEqual([frame('blob.verified', good.id), frame('blob.failed', bad.id)]);
    expect(heard.get(COLLEAGUE.id)).toEqual([]);
  });

  test('a reset drops every upload', async () => {
    const demo = await setup();
    await completed(demo);
    demo.store.reset();
    expect(demo.store.workspaceFiles.multipart.uploads.size).toBe(0);
  });

  test('a_part_still_being_read_at_a_reset_is_refused', async () => {
    const demo = await setup();
    const upload = await start(demo, 64);
    const [part] = (await getPartUrls(demo.t, upload.blobId, [1])).parts;
    const content = new Blob([fileBytes(64)]);
    const read = content.arrayBuffer.bind(content);
    content.arrayBuffer = async () => {
      demo.store.reset();
      return read();
    };
    expect(await answer(await demo.fetch(part.url, { method: 'PUT', body: content }))).toEqual(NOT_FOUND);
  });
});
