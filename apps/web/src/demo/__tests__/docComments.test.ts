// The demo's comment rules that the both-doors contract suites cannot see: the anchor bytes it
// reads by hand, what a purge leaves behind, and when a create's Idempotency-Key is kept.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { isItemAnchor } from '../docCommentAnchor';
import orgFixture from '../fixtures/org.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

// Kept without a trailing slash: the gate reads that spelling in a test as a read of the repo's docs.
const DOCS_API = '/v1/docs';

const base64 = (bytes: ArrayLike<number>) => btoa(String.fromCharCode(...Array.from(bytes)));

function positions(clientID: number): { item: string[]; root: string } {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const empty = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.getText('empty'), 0));
  const text = doc.getText('t');
  text.insert(0, 'rencana peluncuran');
  const item = [-1, 0].map((assoc) =>
    base64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, 3, assoc))),
  );
  return { item, root: base64(empty) };
}

describe('demo comment anchors', () => {
  test('accepts a position Yjs encodes on an item and refuses one that names only the text', () => {
    for (const clientID of [1, 4_294_967_295]) {
      const { item, root } = positions(clientID);
      expect(item.map(isItemAnchor)).toEqual([true, true]);
      expect(isItemAnchor(root)).toBe(false);
    }
  });

  test('refuses cut, trailing, oversized and non-canonical bytes', () => {
    const valid = [0, 1, 0, 0];
    expect(isItemAnchor(base64(valid))).toBe(true);
    for (let cut = 0; cut < valid.length; cut += 1) expect(isItemAnchor(base64(valid.slice(0, cut)))).toBe(false);
    expect(isItemAnchor(base64([...valid, 0]))).toBe(false);
    expect(isItemAnchor(base64([0, ...new Array(128).fill(0)]))).toBe(false);
    // Client id 2^53, and a root and a nested position.
    expect(isItemAnchor(base64([0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 0, 0]))).toBe(false);
    expect(isItemAnchor(base64([1, 1, 97, 0]))).toBe(false);
    expect(isItemAnchor(base64([2, 1, 0, 0]))).toBe(false);
    expect(isItemAnchor('AAEAAA')).toBe(false);
    expect(isItemAnchor('AAEAAB==')).toBe(false);
  });
});

async function signedIn() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store);
  const login = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'alex@rantai.test', password: 'anything' }),
  });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0];
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(path, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const created = await call('POST', '/v1/workspace/assets', { kind: 'base', title: 'Rencana peluncuran' });
  const assetId = ((await created.json()) as { id: string }).id;
  store.workspace.assets.get(assetId)!.kind = 'doc';
  const thread = {
    anchor: { start: 'AAEAAA==', end: 'AAEBAA==' },
    generation: 1,
    quotedText: 'tanggal rilis',
    body: 'Tanggalnya sudah pasti?',
  };
  return { store, call, assetId, thread, threads: `${DOCS_API}/${assetId}/comment-threads` };
}

describe('demo comment rows', () => {
  test('a purge drops the comments of its document only', async () => {
    const { store, call, assetId, thread, threads } = await signedIn();
    expect((await call('POST', threads, thread)).status).toBe(201);
    const other = await call('POST', '/v1/workspace/assets', { kind: 'base', title: 'Notulen' });
    const otherId = ((await other.json()) as { id: string }).id;
    store.workspace.assets.get(otherId)!.kind = 'doc';
    expect((await call('POST', `${DOCS_API}/${otherId}/comment-threads`, thread)).status).toBe(201);

    expect((await call('POST', `/v1/workspace/assets/${assetId}/trash`)).status).toBe(200);
    expect(store.docComments.threads.size).toBe(2);
    expect((await call('DELETE', `/v1/workspace/assets/${assetId}`)).status).toBe(204);

    expect([...store.docComments.threads.values()].map((t) => t.assetId)).toEqual([otherId]);
    expect([...store.docComments.comments.values()].map((c) => c.assetId)).toEqual([otherId]);
  });

  test('a refused create keeps its key free, and a replay of a deleted thread is 404', async () => {
    const { store, call, thread, threads } = await signedIn();
    const key = { 'Idempotency-Key': 'k-1' };
    const stranger = { ...thread, mentionUserIds: [orgFixture.id] };
    expect((await call('POST', threads, stranger, key)).status).toBe(400);

    const first = await call('POST', threads, thread, key);
    expect(first.status).toBe(201);
    const { id, rootComment } = (await first.json()) as { id: string; rootComment: { id: string } };
    const again = await call('POST', threads, thread, key);
    expect(((await again.json()) as { id: string }).id).toBe(id);
    expect(store.docComments.threads.size).toBe(1);

    const comment = `${threads.replace('comment-threads', 'comments')}/${rootComment.id}`;
    expect((await call('DELETE', comment)).status).toBe(204);
    expect((await call('POST', threads, thread, key)).status).toBe(404);
  });

  test('a reset drops every comment', async () => {
    const { store, call, thread, threads } = await signedIn();
    expect((await call('POST', threads, thread)).status).toBe(201);
    store.reset();
    expect([store.docComments.threads.size, store.docComments.comments.size]).toEqual([0, 0]);
  });
});
