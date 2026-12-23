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
  const res = await app.fetch('/v1/workspace/assets', post({ kind, title: 'Plan' }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function codeOf(res: Response): Promise<[number, string]> {
  return [res.status, ((await res.json()) as { error: { code: string } }).error.code];
}

describe('which kinds have a document', () => {
  test('a doc has one', () => {
    expect(hasDocument('doc')).toBe(true);
  });

  test('the other kinds, and a name no kind has, have none', async () => {
    for (const kind of ['file', 'slide', 'form', 'base', 'toString', '']) {
      expect([kind, hasDocument(kind)]).toEqual([kind, false]);
      await expect(documentRulesOf(kind)).rejects.toThrow();
    }
  });

  test.each(['slide', 'form', 'base'])('a %s has no ticket, state, version or role', async (kind) => {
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
