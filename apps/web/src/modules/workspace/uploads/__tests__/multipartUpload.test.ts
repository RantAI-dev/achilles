// Large files in parts: what is sent, how often, and what each refusal does to the row.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { ApiError } from '../../../../api/errors';
import { uploadRefusal } from '../../../../api/uploadLimits';
import { MAX_MULTIPART_BYTES, PART_SIZE_BYTES } from '../../../../demo/multipartStore';
import { driveUploadRefusal, goesInParts, MULTIPART_MESSAGES } from '../multipartRules';
import { countProgress, newMultipartState } from '../multipartState';
import type { InternalItem } from '../uploadQueueTypes';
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
  watched,
} from './multipartHarness';

let removeStorage = () => {};
beforeAll(() => {
  removeStorage = installMemorySessionStorage();
});
afterAll(() => removeStorage());
afterEach(() => {
  dropQueues();
  sessionStorage.clear();
});

const PARTS = /\/v1\/blobs\/multipart\/[^/]+\/parts$/;
const UPLOAD = /\/v1\/blobs\/multipart\/[^/]+$/;
const COMPLETE = /\/complete$/;
const START = /\/v1\/workspace\/uploads\/multipart$/;
const ATTACH = /\/v1\/workspace\/files$/;

/** Sends one file to `checking`, finishes the check and waits for the attach. */
async function finish(demo: ReturnType<typeof demoUploads>, queue: ReturnType<ReturnType<typeof demoUploads>['queue']>, id: string) {
  await reaches(queue, id, 'checking');
  const blobId = demo.records.list()[0].blobId;
  await demo.check(blobId);
  queue.wake(blobId);
  await reaches(queue, id, 'done');
}

describe('which way a file goes', () => {
  test('a file over 16 MiB goes in parts, or over the single limit when that is lower', () => {
    expect(goesInParts(16 * MIB, LIMITS)).toBe(false);
    expect(goesInParts(16 * MIB + 1, LIMITS)).toBe(true);
    expect(goesInParts(11, { ...LIMITS, maxBytes: 10 })).toBe(true);
    expect(goesInParts(100 * MIB, { ...LIMITS, multipartMaxBytes: null })).toBe(false);
  });

  test('without the field in /me a large file goes in one request, and the single limit holds', async () => {
    const demo = demoUploads();
    const queue = demo.queue({ ...LIMITS, multipartMaxBytes: null });
    const [id, over] = queue.enqueue([bigFile('site-survey.zip'), bigFile('archive.zip', 26)], null);
    await reaches(queue, id, 'done');

    expect(demo.asked('POST', START)).toHaveLength(0);
    expect(demo.records.list()).toHaveLength(0);
    expect(row(queue, over).message).toBe('"archive.zip" is larger than the 25 MB limit for one file.');
  });

  test('chat_keeps_the_single_upload_limit', () => {
    const video = { name: 'town-hall.mp4', size: 200 * MIB };
    expect(uploadRefusal(video, LIMITS)).toBe('"town-hall.mp4" is larger than the 25 MB limit for one file.');
    expect(driveUploadRefusal(video, LIMITS)).toBeNull();
  });

  test('a file over the limit for parts is refused before any request, with that limit', () => {
    const demo = demoUploads();
    const queue = demo.queue({ ...LIMITS, multipartMaxBytes: 16 * MIB });
    const [id] = queue.enqueue([bigFile('archive.zip')], null);
    expect(row(queue, id).status).toBe('failed');
    expect(row(queue, id).message).toBe('"archive.zip" is larger than the 16 MB limit for one file.');
    expect(row(queue, id).retryable).toBe(false);
    expect(demo.requests).toHaveLength(0);
  });
});

describe('sending the parts', () => {
  test('the file arrives in the Drive and the row counts every byte', async () => {
    const demo = demoUploads();
    const queue = demo.queue();
    const file = bigFile('site-survey.zip');
    const seen: number[] = [];
    queue.subscribe(() => seen.push(queue.getSnapshot()[0]?.sentBytes ?? 0));
    const [id] = queue.enqueue([file], null);
    await finish(demo, queue, id);

    expect([...demo.puts].sort()).toEqual([1, 2, 3]);
    expect(row(queue, id).sentBytes).toBe(file.size);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(demo.counts.attached).toBe(1);
    expect(demo.records.list()).toHaveLength(0);
  });

  test('bytes in flight are counted, and a part that is lost takes none back', async () => {
    const state = newMultipartState(0, null);
    state.partSizeBytes = 8 * MIB;
    const item = { view: { sizeBytes: 17 * MIB }, multipart: state } as unknown as InternalItem;
    state.etags.set(1, '"a"');
    state.loaded.set(2, 5 * MIB);
    countProgress(item);
    expect(item.view.sentBytes).toBe(13 * MIB);

    state.loaded.delete(2);
    countProgress(item);
    expect(item.view.sentBytes).toBe(13 * MIB);

    // And the sending notes them: an XHR that reports half of each part and never ends.
    const demo = demoUploads();
    const request = demo.transport.request.bind(demo.transport);
    demo.transport.request = async <T>(req: Parameters<typeof request>[0]) => {
      const answer = await request<T>(req);
      if (!PARTS.test(req.path)) return answer;
      return JSON.parse(JSON.stringify(answer).replaceAll('blobs.demo.invalid', 'storage.example')) as T;
    };
    class HalfSent {
      upload: { onprogress?: (event: object) => void } = {};
      open() {}
      abort() {}
      send(body: Blob) {
        queueMicrotask(() =>
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size / 2, total: body.size })
        );
      }
    }
    const xhr = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
    Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: HalfSent });
    try {
      const queue = demo.queue();
      const [id] = queue.enqueue([bigFile('minutes.zip')], null);
      await until(() => row(queue, id).sentBytes === 8.5 * MIB, () => row(queue, id));
      queue.cancel(id);
    } finally {
      if (xhr) Object.defineProperty(globalThis, 'XMLHttpRequest', xhr);
      else delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    }
  });

  test('only a large file being sent holds the tab open', async () => {
    const demo = demoUploads();
    demo.hooks.put = (_n, init) => hang(init);
    const queue = demo.queue();
    queue.enqueue([bigFile('note.txt', 1)], null);
    await until(() => demo.puts.length === 1, 'the small file is being sent');
    expect(queue.isSendingLarge()).toBe(false);

    const [id] = queue.enqueue([bigFile('footage.mov')], null);
    expect(queue.isSendingLarge()).toBe(true);
    queue.cancel(id);
    expect(queue.isSendingLarge()).toBe(false);
  });

  test('the_whole_file_is_never_read_at_once', async () => {
    const demo = demoUploads();
    const queue = demo.queue();
    const { source, reads, most } = watched(bigFile('plan.pdf', 34));
    const [id] = queue.enqueue([source], null);
    await finish(demo, queue, id);

    // Five parts, then the first bytes for the thumbnail.
    expect(reads.length).toBe(6);
    expect(Math.max(...reads)).toBe(PART_SIZE_BYTES);
    expect(reads.at(-1)).toBe(64);
    expect(most()).toBe(1);
  });

  test('three parts of a file are in flight at once, and each digest is written before its PUT', async () => {
    const demo = demoUploads();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const unwritten: number[] = [];
    demo.hooks.put = async (partNumber, _init, forward) => {
      if (demo.records.list()[0]?.digests[partNumber] === undefined) unwritten.push(partNumber);
      await gate;
      return forward();
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('footage.mov', 34)], null);
    await until(() => demo.puts.length === 3, 'three parts in flight');
    // Time enough for a fourth, were it let through.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(demo.puts).toHaveLength(3);
    release();
    await finish(demo, queue, id);
    expect(demo.puts).toHaveLength(5);
    expect(unwritten).toEqual([]);
  });

  test('an_opaque_error_renews_the_part_urls_once', async () => {
    const demo = demoUploads();
    let expired = false;
    demo.hooks.after = (req) => {
      if (expired || !PARTS.test(req.path)) return;
      expired = true;
      demo.parts.expirePartUrls();
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('ledger.bak')], null);
    // The clock never moves, so only an immediate renewal gets the parts through.
    await finish(demo, queue, id);

    expect(demo.asked('POST', PARTS)).toHaveLength(2);
    expect(row(queue, id).waiting).toBeFalsy();
  });

  test('a_sent_part_is_never_sent_again', async () => {
    const demo = demoUploads();
    let lost = false;
    demo.hooks.put = async (partNumber, _init, forward) => {
      const answer = await forward();
      if (partNumber !== 2 || lost) return answer;
      lost = true;
      // Storage has the part, the page never hears so.
      throw new TypeError('Failed to fetch');
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('render.mov')], null);
    await finish(demo, queue, id);
    expect(demo.puts.filter((n) => n === 2)).toHaveLength(1);
  });

  test('a lost connection shows waiting, then goes on by itself after the next try', async () => {
    const demo = demoUploads();
    let down = true;
    demo.hooks.put = (_n, _init, forward) => (down ? Promise.reject(new TypeError('Failed to fetch')) : forward());
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('scan.tiff')], null);
    await until(() => row(queue, id).waiting === true && demo.clock.sleeping === 3, 'the row waits');
    expect(row(queue, id).status).toBe('uploading');

    down = false;
    demo.clock.advance(1000);
    await finish(demo, queue, id);
    expect(row(queue, id).waiting).toBe(false);
  });

  test('other failures wait 1, 2, 4 and 8 seconds, then Retry sends only the missing parts', async () => {
    const demo = demoUploads();
    let broken = true;
    demo.hooks.put = (partNumber, _init, forward) =>
      broken && partNumber === 3 ? Promise.resolve(new Response(null, { status: 500 })) : forward();
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('dataset.parquet')], null);
    for (let tries = 1; tries <= 4; tries += 1) {
      await until(() => demo.clock.waits.length === tries && demo.clock.sleeping === 1, `try ${tries}`);
      demo.clock.advance(demo.clock.waits[tries - 1]);
    }
    await reaches(queue, id, 'failed');
    expect(demo.clock.waits).toEqual([1000, 2000, 4000, 8000]);
    expect(row(queue, id).message).toBe(MULTIPART_MESSAGES.failed);
    expect(row(queue, id).retryable).toBe(true);
    expect(demo.records.list()).toHaveLength(1);

    broken = false;
    const before = demo.puts.length;
    queue.retry(id);
    await finish(demo, queue, id);
    expect(demo.puts.slice(before)).toEqual([3]);
  });
});

describe('complete, check and attach', () => {
  test('a_409_on_complete_sends_the_missing_part', async () => {
    const demo = demoUploads();
    let lost = false;
    demo.hooks.before = (req) => {
      if (lost || !COMPLETE.test(req.path)) return;
      lost = true;
      [...demo.parts.uploads.values()][0].parts.delete(2);
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('backup.tar')], null);
    await finish(demo, queue, id);
    expect(demo.asked('POST', COMPLETE)).toHaveLength(2);
    expect(demo.puts.filter((n) => n === 2)).toHaveLength(2);
    expect(demo.puts.filter((n) => n === 1)).toHaveLength(1);
  });

  test('a second 409 fails with Retry', async () => {
    const demo = demoUploads();
    demo.hooks.before = (req) => {
      if (COMPLETE.test(req.path)) [...demo.parts.uploads.values()][0].parts.delete(2);
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('backup.tar')], null);
    await reaches(queue, id, 'failed');
    expect(demo.asked('POST', COMPLETE)).toHaveLength(2);
    expect(row(queue, id).retryable).toBe(true);
    expect(row(queue, id).message).toBe(MULTIPART_MESSAGES.failed);
  });

  test('polls_when_the_event_does_not_come', async () => {
    const demo = demoUploads();
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('minutes.zip')], null);
    await reaches(queue, id, 'checking');
    const gets = () => demo.asked('GET', UPLOAD).length;
    /** Lets one wait run out and answers how long it was. */
    const poll = async () => {
      await until(() => demo.clock.sleeping === 1, 'a wait');
      const ms = demo.clock.waits.at(-1)!;
      const before = gets();
      demo.clock.advance(ms - 1);
      expect(gets()).toBe(before);
      demo.clock.advance(1);
      await until(() => gets() === before + 1, 'a poll');
      return ms;
    };
    for (let i = 0; i < 20; i += 1) expect(await poll()).toBe(3000);
    expect(await poll()).toBe(10_000);

    await demo.check(demo.records.list()[0].blobId);
    await poll();
    await reaches(queue, id, 'done');
  });

  test('a live message asks at once, without waiting', async () => {
    const demo = demoUploads();
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('minutes.zip')], null);
    await finish(demo, queue, id);
    expect(demo.asked('GET', UPLOAD)).toHaveLength(1);

    // One that comes while `complete` is still unanswered, so before the row waits.
    let answer = () => {};
    demo.hooks.after = (req) =>
      COMPLETE.test(req.path) ? new Promise<void>((resolve) => (answer = resolve)) : undefined;
    const [early] = queue.enqueue([bigFile('agenda.zip')], null);
    await until(() => demo.asked('POST', COMPLETE).length === 2 && demo.records.list().length === 1, 'the complete');
    const blobId = demo.records.list()[0].blobId;
    await until(() => demo.parts.uploads.get(blobId)!.state === 'completing', 'the server has it');
    await demo.check(blobId);
    queue.wake(blobId);
    answer();
    await reaches(queue, early, 'done');
  });

  test('a 403 that a new URL does not cure is counted, and ends with Retry', async () => {
    const demo = demoUploads();
    demo.hooks.put = async () => new Response(null, { status: 403 });
    const queue = demo.queue();
    let waited = false;
    queue.subscribe(() => (waited ||= queue.getSnapshot().some((u) => u.waiting === true)));
    const [id] = queue.enqueue([bigFile('minutes.zip')], null);
    await until(() => (demo.clock.advance(8000), row(queue, id).status === 'failed'), 'the row fails');

    expect(row(queue, id)).toMatchObject({ retryable: true, message: MULTIPART_MESSAGES.failed });
    expect(new Set(demo.clock.waits)).toEqual(new Set([1000, 2000, 4000, 8000]));
    expect(waited).toBe(false);
  });

  test('a failed check ends the row without Retry', async () => {
    const demo = demoUploads();
    demo.parts.failNextCheck = true;
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('export.csv')], null);
    await reaches(queue, id, 'checking');
    const blobId = demo.records.list()[0].blobId;
    await demo.check(blobId);
    queue.wake(blobId);
    await reaches(queue, id, 'failed');
    expect(row(queue, id).message).toBe(MULTIPART_MESSAGES.checkFailed);
    expect(row(queue, id).retryable).toBe(false);
    expect(demo.records.list()).toHaveLength(0);
  });

  test('an attach answered 409 for an attached blob ends as done', async () => {
    const demo = demoUploads();
    demo.hooks.after = (req) => {
      if (ATTACH.test(req.path)) throw new ApiError({ status: 409, code: 'conflict', message: 'attached' });
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('deck.key')], null);
    await finish(demo, queue, id);
    expect(demo.counts.attached).toBe(1);
  });
});

describe('refusals at the start', () => {
  const refused = async (error: ApiError) => {
    const demo = demoUploads();
    demo.hooks.before = (req) => {
      if (START.test(req.path)) throw error;
    };
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('archive.zip')], null);
    await reaches(queue, id, 'failed');
    expect(demo.puts).toHaveLength(0);
    return row(queue, id);
  };

  test('429 asks to cancel one, and never shows the server text', async () => {
    const item = await refused(new ApiError({ status: 429, code: 'rate_limited', message: 'slow down, bucket 7' }));
    expect(item.message).toBe(MULTIPART_MESSAGES.tooMany);
    expect(item.retryable).toBe(true);
  });

  test('a full organization keeps the banner code and its own words', async () => {
    const item = await refused(
      new ApiError({ status: 409, code: 'workspace_storage_limit_reached', message: 'org 12 is at 100%' })
    );
    expect(item.message).toBe(MULTIPART_MESSAGES.storageFull);
    expect(item.error).toBeInstanceOf(ApiError);
    expect(item.retryable).toBe(false);
  });

  test('the demo server refuses the twenty-first open upload', async () => {
    const demo = demoUploads();
    demo.hooks.put = (_n, init) => hang(init);
    for (let i = 0; i < 20; i += 1) {
      await demo.queue().enqueue([bigFile(`held-${i}.bin`)], null);
    }
    await until(() => demo.parts.uploads.size === 20, 'twenty uploads');
    const queue = demo.queue();
    const [id] = queue.enqueue([bigFile('one-more.bin')], null);
    await reaches(queue, id, 'failed');
    expect(row(queue, id).message).toBe(MULTIPART_MESSAGES.tooMany);
  });

  test('the largest upload the demo takes is the limit the Drive holds it to', () => {
    expect(LIMITS.multipartMaxBytes).toBe(MAX_MULTIPART_BYTES);
  });
});
