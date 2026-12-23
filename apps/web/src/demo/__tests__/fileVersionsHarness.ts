// The setup of the demo door's version history tests: signed-in people who call the real client
// functions against one demo store.
import { completeBlob, putUploadedBytes } from '../../api/clients/blobs';
import { createFileVersion, initFileVersionUpload } from '../../api/clients/fileVersions';
import type { FileVersionResult } from '../../api/clients/fileVersionTypes';
import { attachWorkspaceFile, initWorkspaceUpload, type AssetResponse } from '../../api/clients/workspaceFiles';
import { ApiError } from '../../api/errors';
import { createFetchTransport, type FetchLike, type Transport } from '../../api/http';
import orgFixture from '../fixtures/org.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

export const ORG = orgFixture.id;
export const COMPANY_SPACE = '7a1e0000-0000-4000-8000-000000000001';
export const ENGINEERING_SPACE = '00637132-63b1-519f-89a2-5521e22275b6';
export const SEEDED_DOC = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';

export interface Person {
  transport: Transport;
  fetch: FetchLike;
}

export function world() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store) as FetchLike;
  const signIn = async (name: 'alex' | 'jordan' | 'taylor'): Promise<Person> => {
    const email = name === 'taylor' ? 'taylor@northstar.test' : `${name}@rantai.test`;
    const res = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'anything' }),
    });
    if (res.status !== 200) throw new Error(`login of ${email} answered ${res.status}`);
    const cookie = res.headers.getSetCookie().find((line) => line.startsWith('achilles_session='))!.split(';')[0];
    const signed: FetchLike = (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(url, { ...init, headers });
    };
    return { fetch: signed, transport: createFetchTransport({ fetch: signed, baseUrl: '' }) };
  };
  return { store, fetch, signIn };
}

export interface Content {
  filename?: string;
  text: string | Uint8Array<ArrayBuffer>;
  contentType?: string;
}

async function declared({ filename = 'report.pdf', text, contentType = 'application/pdf' }: Content) {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return { bytes, body: { filename, contentType, sizeBytes: bytes.byteLength, sha256 } };
}

/** Upload start, PUT and complete: one ready blob reserved for a new version of `assetId`. */
export async function readyVersionBlob(person: Person, assetId: string, content: Content): Promise<string> {
  const { bytes, body } = await declared(content);
  const created = await initFileVersionUpload(person.transport, assetId, body);
  await putUploadedBytes(person.fetch, created.upload, bytes.buffer);
  await completeBlob(person.transport, created.blob.id);
  return created.blob.id;
}

export async function newVersion(person: Person, assetId: string, content: Content): Promise<FileVersionResult> {
  return createFileVersion(person.transport, assetId, await readyVersionBlob(person, assetId, content));
}

export async function newFile(person: Person, content: Content, spaceId?: string): Promise<AssetResponse> {
  const { bytes, body } = await declared(content);
  const created = await initWorkspaceUpload(person.transport, { ...body, ...(spaceId ? { spaceId } : {}) });
  await putUploadedBytes(person.fetch, created.upload, bytes.buffer);
  await completeBlob(person.transport, created.blob.id);
  return attachWorkspaceFile(person.transport, { blobId: created.blob.id, ...(spaceId ? { spaceId } : {}) });
}

export async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('the request was not refused');
}

export async function refusedAs(promise: Promise<unknown>): Promise<[number, string]> {
  const error = await refusal(promise);
  return [error.status, error.code];
}

export function jpegBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
}

/** A file the sniff reads as a picture, so it may carry a thumbnail. */
export async function newPhoto(person: Person): Promise<AssetResponse> {
  return newFile(person, { filename: 'site.jpg', text: jpegBytes(900, 600), contentType: 'image/jpeg' });
}
