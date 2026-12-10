import { afterEach, describe, expect, it } from 'bun:test';
import { ApiError, GENERIC_ERROR_TEXT } from '../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { resetAllStores } from '../../../store/resetRegistry';
import {
  clearDraft,
  getDraftSnapshot,
  MAX_COMPOSER_ATTACHMENTS,
  removeDraftAttachment,
  setDraftText,
  setDraftUploadDeps,
  stageFiles,
} from '../state/composerDrafts';

const AT = '2026-12-04T08:30:00.000Z';

function makeFile(name: string): File {
  return new File(['hello'], name, { type: 'text/plain' });
}

afterEach(() => {
  setDraftUploadDeps(null);
  resetAllStores();
});

describe('composerDrafts store', () => {
  it('keeps drafts separate per conversation and clears all on resetAllStores', () => {
    setDraftText('c1', 'hello one');
    setDraftText('c2', 'hello two');
    expect(getDraftSnapshot('c1').text).toBe('hello one');
    expect(getDraftSnapshot('c2').text).toBe('hello two');

    clearDraft('c1');
    expect(getDraftSnapshot('c1').text).toBe('');
    expect(getDraftSnapshot('c2').text).toBe('hello two');

    resetAllStores();
    expect(getDraftSnapshot('c2').text).toBe('');
  });

  it('stageFiles enforces the 10-file limit and starts uploads using active upload deps', async () => {
    const requests: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        if (req.method === 'POST' && req.path === '/v1/blobs') {
          const n = requests.filter((r) => r.path === '/v1/blobs').length;
          return {
            blob: { id: `b-${n}`, filename: `f${n}.txt`, contentType: 'text/plain', sizeBytes: 5, status: 'pending' },
            upload: { method: 'PUT', url: `https://blobs.example/up/b-${n}`, expiresAt: AT, headers: [] },
          } as T;
        }
        if (req.method === 'POST' && req.path.endsWith('/complete')) {
          const id = req.path.split('/')[3];
          return {
            blob: { id, filename: `${id}.txt`, contentType: 'text/plain', sizeBytes: 5, status: 'ready' },
          } as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const external: FetchLike = async () => new Response(null, { status: 200 });
    setDraftUploadDeps({ transport, external });

    const files = Array.from({ length: MAX_COMPOSER_ATTACHMENTS + 2 }, (_, i) => makeFile(`f${i}.txt`));
    stageFiles('c1', files);

    const initial = getDraftSnapshot('c1');
    expect(initial.attachments).toHaveLength(MAX_COMPOSER_ATTACHMENTS);
    expect(initial.limitNote).toContain('Only the first 10 file(s)');

    await new Promise((r) => setTimeout(r, 30));
    const ready = getDraftSnapshot('c1');
    expect(ready.attachments.every((a) => a.status === 'ready')).toBe(true);
  });

  it('ignores 404 and 409 from DELETE /v1/blobs/{id} and cancels when removed before create returns', async () => {
    const deleted: string[] = [];
    let notifyCreateStarted!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      notifyCreateStarted = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let nextCreate = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === '/v1/blobs') {
          nextCreate += 1;
          if (nextCreate === 1) {
            notifyCreateStarted();
            await createGate;
            return {
              blob: { id: 'b-race', filename: 'race.txt', contentType: 'text/plain', sizeBytes: 5, status: 'pending' },
              upload: { method: 'PUT', url: 'https://blobs.example/up/b-race', expiresAt: AT, headers: [] },
            } as T;
          }
          return {
            blob: { id: 'b-fail', filename: 'fail.txt', contentType: 'text/plain', sizeBytes: 5, status: 'pending' },
            upload: { method: 'PUT', url: 'https://blobs.example/up/b-fail', expiresAt: AT, headers: [] },
          } as T;
        }
        if (req.method === 'DELETE') {
          deleted.push(req.path);
          if (deleted.length === 1) {
            throw new ApiError({ status: 404, code: 'not_found', message: 'gone' });
          }
          throw new ApiError({ status: 409, code: 'conflict', message: 'ready' });
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const external: FetchLike = async () => new Response(null, { status: 500 });
    setDraftUploadDeps({ transport, external });

    // Removed while POST /v1/blobs is in flight -> onCreated triggers DELETE (404 ignored).
    stageFiles('c1', [makeFile('race.txt')]);
    await createStarted;
    const localId = getDraftSnapshot('c1').attachments[0].localId;
    removeDraftAttachment('c1', localId);
    expect(getDraftSnapshot('c1').attachments).toHaveLength(0);
    releaseCreate();
    await new Promise((r) => setTimeout(r, 20));
    expect(deleted).toEqual(['/v1/blobs/b-race']);

    // Failed upload removed -> DELETE triggers (409 ignored).
    stageFiles('c1', [makeFile('fail.txt')]);
    await new Promise((r) => setTimeout(r, 20));
    const failedAtt = getDraftSnapshot('c1').attachments[0];
    expect(failedAtt.status).toBe('failed');
    removeDraftAttachment('c1', failedAtt.localId);
    await new Promise((r) => setTimeout(r, 20));
    expect(deleted).toEqual(['/v1/blobs/b-race', '/v1/blobs/b-fail']);
  });

  it('records the fallback text, never raw internal text, when the upload throws a plain Error', async () => {
    const transport: Transport = {
      async request<T>(): Promise<T> {
        throw new Error('livekit: ws closed 1006');
      },
    };
    setDraftUploadDeps({ transport, external: (async () => new Response(null, { status: 200 })) as FetchLike });
    stageFiles('c1', [makeFile('broken.txt')]);
    await new Promise((r) => setTimeout(r, 20));
    const att = getDraftSnapshot('c1').attachments[0];
    expect(att.status).toBe('failed');
    expect(att.error).toBe(GENERIC_ERROR_TEXT);
    expect(att.error).not.toContain('livekit');
  });

  it('keeps the server table message for an ApiError failure', async () => {
    const transport: Transport = {
      async request<T>(): Promise<T> {
        throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the upload.' });
      },
    };
    setDraftUploadDeps({ transport, external: (async () => new Response(null, { status: 200 })) as FetchLike });
    stageFiles('c1', [makeFile('refused.txt')]);
    await new Promise((r) => setTimeout(r, 20));
    const att = getDraftSnapshot('c1').attachments[0];
    expect(att.status).toBe('failed');
    expect(att.error).toBe('Storage refused the upload.');
  });

  it('shows the generic fallback, not transport jargon, when no upload transport is available', () => {
    stageFiles('c1', [makeFile('nodeps.txt')]);
    const att = getDraftSnapshot('c1').attachments[0];
    expect(att.status).toBe('failed');
    expect(att.error).toBe(GENERIC_ERROR_TEXT);
  });
});
