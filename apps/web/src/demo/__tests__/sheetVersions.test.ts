// The state and the kept versions of a sheet in the demo, on the routes of a document.
import { afterEach, describe, expect, test } from 'bun:test';
import { listDocumentVersions, nameLiveVersion, readVersionState, renameVersion } from '../../api/clients/docVersions';
import { cellsOf, closeAllSockets, demo, join, modelOf, newSheet, post, stateOf } from './sheetSocketSupport';

afterEach(closeAllSockets);

/** A new sheet with one cell written over the socket. */
async function written() {
  const app = demo();
  const sheet = await newSheet(app);
  const owner = await join(app, sheet);
  await owner.write(1, 1, 'First');
  return { app, sheet, owner };
}

const contents = (state: Uint8Array) => cellsOf(modelOf(state)).map(([, , content]) => content);
const shown = async (app: ReturnType<typeof demo>, sheet: string) => contents(await stateOf(app, sheet));

describe('the state and versions of a sheet', () => {
  test('a new sheet has an empty state, the first generation and no version', async () => {
    const app = demo();
    const sheet = await newSheet(app);
    expect([...(await stateOf(app, sheet))]).toEqual([0, 0]);
    expect(await listDocumentVersions(app.transport, sheet)).toEqual({ data: [], nextCursor: null, generation: 1 });
  });

  test('a named version keeps what the sheet held, and takes another name', async () => {
    const { app, sheet, owner } = await written();
    const named = await nameLiveVersion(app.transport, sheet, 'Planned');
    expect(named).toMatchObject({ kind: 'named', name: 'Planned', isCurrent: true });
    await owner.write(2, 1, 'Second');
    expect(contents(await readVersionState(app.transport, sheet, named.id))).toEqual(['First']);
    expect(await shown(app, sheet)).toEqual(['First', 'Second']);
    const renamed = await renameVersion(app.transport, sheet, named.id, 'As planned');
    expect(renamed).toMatchObject({ id: named.id, name: 'As planned', isCurrent: false });
  });

  test('a restore is refused with 409 conflict and changes nothing', async () => {
    const { app, sheet, owner } = await written();
    const named = await nameLiveVersion(app.transport, sheet, 'Planned');
    await owner.write(2, 1, 'Second');
    const before = await listDocumentVersions(app.transport, sheet);
    const res = await app.fetch(`/v1/crdt/${sheet}/versions/${named.id}/restore`, post({ expectedGeneration: 1 }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect(await listDocumentVersions(app.transport, sheet)).toEqual(before);
    expect(await shown(app, sheet)).toEqual(['First', 'Second']);
  });
});

describe('a sheet that is duplicated, trashed or purged', () => {
  test('a duplicate is refused with 409 conflict and makes no copy', async () => {
    const { app, sheet } = await written();
    await nameLiveVersion(app.transport, sheet, 'Planned');
    const before = app.store.workspace.assets.size;
    const res = await app.fetch(`/v1/workspace/assets/${sheet}/duplicate`, post({}));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect(app.store.workspace.assets.size).toBe(before);
  });

  test('in the trash it has no state and no ticket, and a restore is refused', async () => {
    const { app, sheet } = await written();
    expect((await app.fetch(`/v1/workspace/assets/${sheet}/trash`, post({}))).status).toBe(200);
    expect((await app.fetch(`/v1/crdt/${sheet}/state`)).status).toBe(404);
    expect((await app.fetch(`/v1/crdt/${sheet}/ws-ticket`, { method: 'POST' })).status).toBe(404);
    const res = await app.fetch(`/v1/workspace/assets/${sheet}/restore`, post({}));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect((await app.fetch(`/v1/crdt/${sheet}/state`)).status).toBe(404);
  });

  test('a purge drops the state and the versions', async () => {
    const { app, sheet } = await written();
    await nameLiveVersion(app.transport, sheet, 'Planned');
    expect((await app.fetch(`/v1/workspace/assets/${sheet}/trash`, post({}))).status).toBe(200);
    expect((await app.fetch(`/v1/workspace/assets/${sheet}`, { method: 'DELETE' })).status).toBe(204);
    expect(app.store.docVersions.documents.has(sheet)).toBe(false);
  });
});
