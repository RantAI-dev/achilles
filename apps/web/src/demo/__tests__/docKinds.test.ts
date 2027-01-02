// The table of asset kinds that have a document. A kind outside it answers as a file that has none.
import { describe, expect, test } from 'bun:test';
import { documentRulesOf, hasDocument } from '../docKinds';
import { docRoleFor } from '../docSockets';
import orgFixture from '../fixtures/org.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore, DEFAULT_DEMO_USER } from '../transport';

function demo() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { capabilities: ['workspace', 'docs.versions'] });
  return { store, fetch };
}

const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function made(app: ReturnType<typeof demo>, kind: string): Promise<string> {
  // A closed kind is made behind the API, as a row written before the closure.
  const closed = kind === 'doc' || kind === 'sheet' || kind === 'slide';
  const res = await app.fetch('/v1/workspace/assets', post({ kind: closed ? 'base' : kind, title: 'Plan' }));
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { id: string }).id;
  if (closed) app.store.workspace.assets.get(id)!.kind = kind;
  return id;
}

async function codeOf(res: Response): Promise<[number, string]> {
  return [res.status, ((await res.json()) as { error: { code: string } }).error.code];
}

describe('which kinds have a document', () => {
  test.each(['doc', 'sheet', 'slide'])('a %s has one', async (kind) => {
    expect(hasDocument(kind)).toBe(true);
    expect(typeof (await documentRulesOf(kind)).open).toBe('function');
  });

  test('a sheet has a ticket, a state, versions and a role', async () => {
    const app = demo();
    const id = await made(app, 'sheet');
    expect((await app.fetch(`/v1/crdt/${id}/ws-ticket`, { method: 'POST' })).status).toBe(201);
    expect((await app.fetch(`/v1/crdt/${id}/state`)).status).toBe(200);
    expect((await app.fetch(`/v1/crdt/${id}/versions`)).status).toBe(200);
    expect(docRoleFor(app.store, orgFixture.id, DEFAULT_DEMO_USER.id, id)).toBe('editor');
  });

  test('the other kinds, and a name no kind has, have none', async () => {
    for (const kind of ['file', 'form', 'base', 'toString', '']) {
      expect([kind, hasDocument(kind)]).toEqual([kind, false]);
      await expect(documentRulesOf(kind)).rejects.toThrow();
    }
  });

  test.each(['form', 'base'])('a %s has no ticket, state, version or role', async (kind) => {
    const app = demo();
    const id = await made(app, kind);
    for (const answer of [
      await app.fetch(`/v1/crdt/${id}/ws-ticket`, { method: 'POST' }),
      await app.fetch(`/v1/crdt/${id}/state`),
      await app.fetch(`/v1/crdt/${id}/versions`),
      await app.fetch(`/v1/crdt/${id}/versions`, post({ name: 'First' })),
    ]) {
      expect(await codeOf(answer)).toEqual([404, 'not_found']);
    }
    expect(docRoleFor(app.store, orgFixture.id, DEFAULT_DEMO_USER.id, id)).toBeNull();
  });
});
