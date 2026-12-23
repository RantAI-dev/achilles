// The upload of a new version, run against the demo door with real handlers.
import { describe, expect, test } from 'bun:test';
import { listFileVersions } from '../../../../api/clients/fileVersions';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { UploadSource } from '../../../../api/clients/blobs';
import type { UploadLimits } from '../../../../api/uploadLimits';
import {
  ENGINEERING_SPACE,
  jpegBytes,
  newFile,
  newPhoto,
  newVersion,
  ORG,
  world,
  type Person,
} from '../../../../demo/__tests__/fileVersionsHarness';
import { DriveUploadQueue } from '../useDriveUploads';
import { SOMEONE_ELSE_UPLOADED } from '../versionUpload';
import { waitFor } from './uploadQueueDoubles';

function picked(name: string, bytes: Uint8Array<ArrayBuffer>, type: string): UploadSource {
  return { name, type, size: bytes.byteLength, arrayBuffer: () => Promise.resolve(bytes.buffer.slice(0)) };
}
const nextPdf = () => picked('next.pdf', new TextEncoder().encode('the next bytes'), 'application/pdf');

interface Hooks {
  before?: (request: TransportRequest) => Promise<void> | void;
  /** Throwing here loses an answer the demo door already gave. */
  after?: (request: TransportRequest) => void;
}

function spied(person: Person, hooks: Hooks = {}) {
  const sent: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(request: TransportRequest): Promise<T> {
      sent.push(request);
      await hooks.before?.(request);
      const answer = await person.transport.request<T>(request);
      hooks.after?.(request);
      return answer;
    },
  };
  return { transport, sent };
}

const makesVersion = (request: TransportRequest) => request.method === 'POST' && request.path.endsWith('/versions');
const lost = () => new ApiError({ status: 0, code: 'unavailable', message: 'offline' });

interface SceneOptions {
  space?: string;
  answerLimitMs?: number;
  limits?: UploadLimits;
}

async function scene(hooks: Hooks = {}, options: SceneOptions = {}) {
  const w = world();
  const alex = await w.signIn('alex');
  const file = await newFile(alex, { text: 'first' }, options.space);
  const { transport, sent } = spied(alex, hooks);
  const stale: string[] = [];
  const queue = new DriveUploadQueue({
    transport,
    external: alex.fetch,
    onStale: () => stale.push('stale'),
    versionAnswerLimitMs: options.answerLimitMs,
    getUploadLimits: options.limits && (() => options.limits!),
    thumbnailRetryDelayMs: () => 0,
    makeThumbnail: () => Promise.resolve(new Blob([jpegBytes(100, 100)], { type: 'image/jpeg' })),
  });
  const upload = (source = nextPdf(), assetId = file.id) =>
    queue.enqueueVersion(source, { assetId, seenVersionNumber: 1 });
  const rows = async (assetId = file.id) => (await listFileVersions(alex.transport, assetId)).data;
  const deletes = () => sent.filter((request) => request.method === 'DELETE');
  return { ...w, alex, file, queue, sent, stale, upload, rows, deletes };
}

describe('a new version through the upload queue', () => {
  test('starts, puts, completes and sends the blob, and shows as a done row', async () => {
    const { queue, upload, sent, file, rows } = await scene();
    const id = upload();
    const done = await waitFor(queue, id, 'done');
    expect(done).toMatchObject({ assetId: file.id, versionOf: file.id, note: null });
    expect(sent.map((r) => `${r.method} ${r.path.split(file.id)[1] ?? 'complete'}`)).toEqual([
      'POST /versions/uploads',
      'POST complete',
      'POST /versions',
    ]);
    expect((await rows()).map((v) => v.versionNumber)).toEqual([2, 1]);
  });

  test('a_new_version_is_never_sent_in_parts', async () => {
    const MIB = 1024 * 1024;
    const limits = { maxBytes: 25 * MIB, storageConfigured: true, multipartMaxBytes: 1024 * MIB };
    const { queue, upload, sent, rows } = await scene({}, { limits });

    // Over the size from which a new file goes in parts, under the limit for one request.
    await waitFor(queue, upload(new File([new Uint8Array(17 * MIB)], 'next.pdf', { type: 'application/pdf' })), 'done');
    expect(sent.some((request) => request.path.includes('multipart'))).toBe(false);
    expect(await rows()).toHaveLength(2);

    const asked = sent.length;
    const over = upload({ name: 'next.pdf', type: 'application/pdf', size: 26 * MIB, arrayBuffer: () => Promise.reject() });
    expect(queue.getSnapshot().find((row) => row.id === over)).toMatchObject({
      status: 'failed',
      message: '"next.pdf" is larger than the 25 MB limit for one file.',
      retryable: false,
    });
    expect(sent).toHaveLength(asked);
  });

  test('a lost answer is sent again with the same blob and makes one version', async () => {
    let losses = 1;
    const { queue, upload, sent, rows } = await scene({
      after: (request) => {
        if (makesVersion(request) && losses-- > 0) throw lost();
      },
    });
    await waitFor(queue, upload(), 'done');
    const posts = sent.filter(makesVersion);
    expect(posts).toHaveLength(2);
    expect(posts[0].body).toEqual(posts[1].body);
    expect(await rows()).toHaveLength(2);
  });

  test('with both answers lost there is no Cancel, only Retry with the same blob', async () => {
    let losses = 2;
    const { queue, upload, sent, rows, deletes, stale } = await scene({
      after: (request) => {
        if (makesVersion(request) && losses-- > 0) throw lost();
      },
    });
    const id = upload();
    const failed = await waitFor(queue, id, 'failed');
    expect(failed).toMatchObject({ noCancel: true, retryable: true, assetId: null });
    expect(stale.length).toBeGreaterThan(0);
    queue.cancel(id);
    expect(queue.getSnapshot()[0].status).toBe('failed');
    queue.retry(id);
    await waitFor(queue, id, 'done');
    const posts = sent.filter(makesVersion);
    expect(new Set(posts.map((post) => JSON.stringify(post.body))).size).toBe(1);
    expect(await rows()).toHaveLength(2);
    expect(deletes()).toEqual([]);
  });

  const neverAnswers = (request: TransportRequest) => (makesVersion(request) ? new Promise<void>(() => {}) : undefined);

  test('a request that never answers is timed out, asked once more, then the row can be retried', async () => {
    const { queue, upload, sent, deletes } = await scene({ before: neverAnswers }, { answerLimitMs: 20 });
    const failed = await waitFor(queue, upload(), 'failed');
    expect(failed).toMatchObject({ message: 'Your version may already have been saved.', retryable: true, noCancel: true });
    const posts = sent.filter(makesVersion);
    expect(posts).toHaveLength(2);
    expect(posts[0].body).toEqual(posts[1].body);
    expect(posts.map((post) => post.signal?.aborted)).toEqual([true, true]);
    expect(deletes()).toEqual([]);
  });

  test('ending the queue stops a request that never answers at once', async () => {
    const { queue, upload, sent, deletes } = await scene({ before: neverAnswers });
    const id = upload();
    await waitFor(queue, id, 'attaching');
    queue.cancelAll();
    await waitFor(queue, id, 'cancelled');
    expect(sent.filter(makesVersion).map((post) => post.signal?.aborted)).toEqual([true]);
    expect(deletes()).toEqual([]);
  });

  test('dismissing or ending a sent upload deletes nothing', async () => {
    const { queue, upload, deletes } = await scene({
      after: (request) => {
        if (makesVersion(request)) throw lost();
      },
    });
    const id = upload();
    await waitFor(queue, id, 'failed');
    queue.dismiss(id);
    expect(queue.getSnapshot()).toEqual([]);
    upload(picked('other.pdf', new TextEncoder().encode('other bytes'), 'application/pdf'));
    await waitFor(queue, queue.getSnapshot()[0].id, 'failed');
    queue.cancelAll();
    expect(deletes()).toEqual([]);
  });

  test('cancel before the blob is sent deletes it and makes no version', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { queue, upload, rows, deletes, store } = await scene({
      before: (request) => (request.path.endsWith('/complete') ? held : undefined),
    });
    const id = upload();
    await waitFor(queue, id, 'finishing');
    expect(queue.getSnapshot()[0].noCancel).toBeUndefined();
    queue.cancel(id);
    release();
    await waitFor(queue, id, 'cancelled');
    expect(deletes()).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
    expect(store.workspaceFiles.reservations.size).toBe(0);
  });

  test('no room says the current version is unchanged and offers Trash', async () => {
    const { queue, upload, rows, store } = await scene();
    store.workspaceFiles.orgQuotaBytes.set(ORG, 0);
    const failed = await waitFor(queue, upload(), 'failed');
    expect(failed).toMatchObject({
      message: 'Your organization has no room for this version. The current version is unchanged.',
      offersTrash: true,
      retryable: false,
    });
    expect(await rows()).toHaveLength(1);
  });

  test('a number further on than the person saw says that someone else uploaded too', async () => {
    const { queue, upload, alex, file } = await scene();
    await newVersion(alex, file.id, { text: 'another person' });
    const done = await waitFor(queue, upload(), 'done');
    expect(done.note).toBe(SOMEONE_ELSE_UPLOADED);
  });

  test('access lost on the way ends in plain words with no retry', async () => {
    let drop = () => {};
    const w = await scene({}, { space: ENGINEERING_SPACE });
    const jordan = await w.signIn('jordan');
    const { transport } = spied(jordan, { before: (request) => (makesVersion(request) ? drop() : undefined) });
    drop = () => void w.store.workspace.assets.delete(w.file.id);
    const queue = new DriveUploadQueue({ transport, external: jordan.fetch });
    const failed = await waitFor(queue, queue.enqueueVersion(nextPdf(), { assetId: w.file.id, seenVersionNumber: 1 }), 'failed');
    expect(failed).toMatchObject({
      message: 'This file is no longer available to you. Your version was not added.',
      retryable: false,
    });
  });

  test('a file moved to Trash on the way, or a viewer, is told and not retried', async () => {
    let trash: () => Promise<unknown> = () => Promise.resolve();
    const w = await scene({ before: async (request) => (makesVersion(request) ? void (await trash()) : undefined) });
    trash = () => w.alex.transport.request({ method: 'POST', path: `/v1/workspace/assets/${w.file.id}/trash` });
    const failed = await waitFor(w.queue, w.upload(), 'failed');
    expect(failed).toMatchObject({ message: 'This file was moved to Trash. Your version was not added.', retryable: false });
  });

  test('after a lost answer a refusal does not claim the version was not added', async () => {
    let posts = 0;
    let trash: () => Promise<unknown> = () => Promise.resolve();
    const w = await scene({
      before: async (request) => {
        if (makesVersion(request) && ++posts === 2) await trash();
      },
      after: (request) => {
        if (makesVersion(request)) throw lost();
      },
    });
    trash = () => w.alex.transport.request({ method: 'POST', path: `/v1/workspace/assets/${w.file.id}/trash` });
    const failed = await waitFor(w.queue, w.upload(), 'failed');
    expect(failed.message).toBe('This file was moved to Trash. Your version may already have been saved.');
  });

  test('the thumbnail names the new version on the first try and on each retry', async () => {
    let refusals = 1;
    const w = world();
    const alex = await w.signIn('alex');
    const photo = await newPhoto(alex);
    const { transport, sent } = spied(alex, {
      before: (request) => {
        if (request.path.includes('/thumbnail') && refusals-- > 0) {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryAfterSeconds: 1 });
        }
      },
    });
    let stored = () => {};
    const landed = new Promise<void>((resolve) => (stored = resolve));
    const queue = new DriveUploadQueue({
      transport,
      external: alex.fetch,
      thumbnailRetryDelayMs: () => 0,
      makeThumbnail: () => Promise.resolve(new Blob([jpegBytes(100, 100)], { type: 'image/jpeg' })),
      onThumbnailStored: () => stored(),
    });
    const next = picked('next.jpg', jpegBytes(640, 480), 'image/jpeg');
    await waitFor(queue, queue.enqueueVersion(next, { assetId: photo.id, seenVersionNumber: 1 }), 'done');
    await landed;
    const current = w.store.workspaceFiles.versionsByAsset.get(photo.id)!;
    const paths = sent.filter((r) => r.method === 'PUT').map((r) => r.path);
    expect(paths).toEqual(Array(2).fill(`/v1/workspace/assets/${photo.id}/thumbnail?versionId=${current.id}`));
    expect(current.thumbnailBlobId).not.toBeNull();
  });
});
