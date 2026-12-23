// The import client: it uploads a source without attaching it to Drive, and names the three job routes.
import { describe, expect, it } from 'bun:test';
import type { FetchLike, Transport, TransportRequest } from '../../http';
import {
  cancelOfficeImport,
  getOfficeImport,
  startOfficeImport,
  uploadOfficeImportSource,
} from '../officeImports';

const BLOB = '0193b2c4-7a1e-7c3f-9d2a-000000000001';

function recorder() {
  const requests: TransportRequest[] = [];
  const puts: string[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      if (req.path === '/v1/workspace/uploads') {
        return {
          blob: { id: BLOB },
          upload: { url: 'https://storage.test/put', method: 'PUT', headers: [] },
        } as T;
      }
      return { blob: { id: BLOB }, id: BLOB } as T;
    },
  };
  const external: FetchLike = async (url) => {
    puts.push(url);
    return new Response(null, { status: 200 });
  };
  return { requests, puts, transport, external };
}

describe('officeImports client', () => {
  it('uploads the source as a workspace upload and never attaches it', async () => {
    const r = recorder();
    const file = new File(['docx bytes'], 'Notes.DOCX', { type: '' });

    const blobId = await uploadOfficeImportSource(r.transport, r.external, file, {
      format: 'docx',
      spaceId: 'space-1',
    });

    expect(blobId).toBe(BLOB);
    expect(r.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      'POST /v1/workspace/uploads',
      `POST /v1/blobs/${BLOB}/complete`,
    ]);
    expect(r.requests[0].body).toMatchObject({
      filename: 'Notes.DOCX',
      // Named from the format: a browser may leave a Word file's type empty.
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 10,
      spaceId: 'space-1',
    });
    expect(r.puts).toEqual(['https://storage.test/put']);
  });

  it('names the start, read and cancel routes', async () => {
    const r = recorder();
    await startOfficeImport(r.transport, { blobId: BLOB, format: 'docx', spaceId: null });
    await getOfficeImport(r.transport, 'job/1');
    await cancelOfficeImport(r.transport, 'job/1');

    expect(r.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      'POST /v1/office/imports',
      'GET /v1/office/imports/job%2F1',
      'POST /v1/office/imports/job%2F1/cancel',
    ]);
    expect(r.requests[0].body).toEqual({ blobId: BLOB, format: 'docx', spaceId: null });
  });
});
