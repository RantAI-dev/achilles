import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { listDocumentVersions, nameLiveVersion, readVersionState, restoreVersion } from '../../api/clients/docVersions';
import { createFetchTransport } from '../../api/http';
import type { PmNode } from '../../lib/docCodec';
import { docStateToPm } from '../../lib/docStateToPm';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const LAUNCH = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const ONBOARDING = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const THREE_WEEKS_MS = 21 * 24 * 60 * 60 * 1000;

function demo() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { capabilities: ['workspace', 'docs.versions'] });
  return { store, fetch, transport: createFetchTransport({ fetch, baseUrl: '' }) };
}

/** Every piece of text of a state, read from Yjs itself. */
function yText(state: Uint8Array): string[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const walk = (node: unknown): string[] => {
    if (node instanceof Y.XmlText) return (node.toDelta() as { insert: string }[]).map((chunk) => chunk.insert);
    const element = node as Y.XmlElement;
    if (element.nodeName === 'mention') return [element.getAttribute('label') ?? ''];
    return element.toArray().flatMap(walk);
  };
  return doc.getXmlFragment('default').toArray().flatMap(walk);
}

function pmNodes(node: PmNode): PmNode[] {
  return [node, ...(node.content ?? []).flatMap(pmNodes)];
}

const pmText = (doc: PmNode) =>
  pmNodes(doc).flatMap((node) => (node.type === 'mention' ? [String(node.attrs?.label)] : (node.text ?? [])));

describe('seeded histories', () => {
  test.each([LAUNCH, ONBOARDING])('%s: 5 to 8 versions over three weeks, every state shown in full', async (assetId) => {
    const { store, transport } = demo();
    const { data, generation, nextCursor } = await listDocumentVersions(transport, assetId);
    expect([generation, nextCursor]).toEqual([1, null]);
    expect(data.length).toBeGreaterThanOrEqual(5);
    expect(data.length).toBeLessThanOrEqual(8);
    expect(data.map((v) => v.isCurrent)).toEqual(data.map((_, i) => i === 0));
    expect(new Set(data.map((v) => v.kind))).toEqual(new Set(['named', 'checkpoint']));
    for (const version of data) {
      const age = Date.now() - Date.parse(version.createdAt);
      expect(age).toBeGreaterThan(0);
      expect(age).toBeLessThan(THREE_WEEKS_MS);
      expect(version.namedBy === null).toBe(version.name === null);
      const state = await readVersionState(transport, assetId, version.id);
      const doc = await docStateToPm(state);
      expect(doc.content?.[0]?.type).toBe('heading');
      // Nothing the fixture holds is dropped by the codec's rules.
      expect(pmText(doc).join('')).toBe(yText(state).join(''));
    }
    const newest = await readVersionState(transport, assetId, data[0].id);
    expect([...store.docVersions.documentOf(assetId).state]).toEqual([...newest]);
    const nodes = pmNodes(await docStateToPm(newest));
    for (const type of ['heading', 'taskList', 'table', 'mention']) expect(nodes.map((n) => n.type)).toContain(type);
    expect(nodes.flatMap((n) => n.marks?.map((m) => m.type) ?? [])).toContain('link');
  });
});

describe('a document that is duplicated or purged', () => {
  const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  test('a copy starts with the live state and no version', async () => {
    const { store, fetch, transport } = demo();
    const res = await fetch(`/v1/workspace/assets/${LAUNCH}/duplicate`, post({}));
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect((await listDocumentVersions(transport, id)).data).toEqual([]);
    const copied = new Uint8Array(await (await fetch(`/v1/crdt/${id}/state`)).arrayBuffer());
    expect([...copied]).toEqual([...store.docVersions.documentOf(LAUNCH).state]);
  });

  test('a purge drops the state and the versions', async () => {
    const { store, fetch, transport } = demo();
    await nameLiveVersion(transport, LAUNCH, 'Before the purge');
    expect(store.docVersions.documents.has(LAUNCH)).toBe(true);
    expect((await fetch(`/v1/workspace/assets/${LAUNCH}/trash`, post({}))).status).toBe(200);
    expect((await fetch(`/v1/workspace/assets/${LAUNCH}`, { method: 'DELETE' })).status).toBe(204);
    expect(store.docVersions.documents.has(LAUNCH)).toBe(false);
  });

  test('a restore with nothing written since the head keeps no new version', async () => {
    const { transport } = demo();
    const before = (await listDocumentVersions(transport, LAUNCH)).data;
    const done = await restoreVersion(transport, LAUNCH, before[before.length - 1].id, 1);
    expect(done).toMatchObject({ generation: 2, previousVersionId: before[0].id });
    expect((await listDocumentVersions(transport, LAUNCH)).data.length).toBe(before.length);
  });
});
