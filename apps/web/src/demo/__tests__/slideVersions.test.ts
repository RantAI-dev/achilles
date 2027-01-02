// The state and the kept versions of a slide deck in the demo, on the routes of a document.
import { afterEach, describe, expect, test } from 'bun:test';
import { listDocumentVersions, nameLiveVersion, readVersionState, renameVersion } from '../../api/clients/docVersions';
import { demo, post, stateOf } from './sheetSocketSupport';
import { closeAllSockets, join, modelOf, newDeck } from './slideSocketSupport';

afterEach(closeAllSockets);

/** A new deck with its first slide named over the socket. */
async function written() {
  const app = demo();
  const deck = await newDeck(app);
  const owner = await join(app, deck);
  await owner.act((model) => model.actions.setSlideName('s1', 'First'));
  return { app, deck, owner };
}

const names = (state: Uint8Array) => modelOf(state).slides().map((slide) => slide.name);
const shown = async (app: ReturnType<typeof demo>, deck: string) => names(await stateOf(app, deck));

describe('the state and versions of a deck', () => {
  test('a new deck has an empty state, the first generation and no version', async () => {
    const app = demo();
    const deck = await newDeck(app);
    expect([...(await stateOf(app, deck))]).toEqual([0, 0]);
    expect(await listDocumentVersions(app.transport, deck)).toEqual({ data: [], nextCursor: null, generation: 1 });
  });

  test('a named version keeps what the deck held, and takes another name', async () => {
    const { app, deck, owner } = await written();
    const named = await nameLiveVersion(app.transport, deck, 'Planned');
    expect(named).toMatchObject({ kind: 'named', name: 'Planned', isCurrent: true });
    await owner.act((model) => model.actions.addSlide('s1'));
    expect(names(await readVersionState(app.transport, deck, named.id))).toStrictEqual(['First']);
    expect(await shown(app, deck)).toStrictEqual(['First', null]);
    const renamed = await renameVersion(app.transport, deck, named.id, 'As planned');
    expect(renamed).toMatchObject({ id: named.id, name: 'As planned', isCurrent: false });
  });

  test('a restore is refused with 409 conflict and changes nothing', async () => {
    const { app, deck, owner } = await written();
    const named = await nameLiveVersion(app.transport, deck, 'Planned');
    await owner.act((model) => model.actions.addSlide('s1'));
    const before = await listDocumentVersions(app.transport, deck);
    const shownBefore = await shown(app, deck);
    const res = await app.fetch(`/v1/crdt/${deck}/versions/${named.id}/restore`, post({ expectedGeneration: 1 }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect(await listDocumentVersions(app.transport, deck)).toEqual(before);
    expect(await shown(app, deck)).toStrictEqual(shownBefore);
  });
});

describe('a deck that is duplicated, trashed or purged', () => {
  test('a duplicate is refused with 409 conflict and makes no copy', async () => {
    const { app, deck } = await written();
    await nameLiveVersion(app.transport, deck, 'Planned');
    const before = app.store.workspace.assets.size;
    const res = await app.fetch(`/v1/workspace/assets/${deck}/duplicate`, post({}));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect(app.store.workspace.assets.size).toBe(before);
  });

  test('in the trash it has no state and no ticket, and a restore is refused', async () => {
    const { app, deck } = await written();
    expect((await app.fetch(`/v1/workspace/assets/${deck}/trash`, post({}))).status).toBe(200);
    expect((await app.fetch(`/v1/crdt/${deck}/state`)).status).toBe(404);
    expect((await app.fetch(`/v1/crdt/${deck}/ws-ticket`, { method: 'POST' })).status).toBe(404);
    const res = await app.fetch(`/v1/workspace/assets/${deck}/restore`, post({}));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect((await app.fetch(`/v1/crdt/${deck}/state`)).status).toBe(404);
  });

  test('a purge drops the state and the versions', async () => {
    const { app, deck } = await written();
    await nameLiveVersion(app.transport, deck, 'Planned');
    expect((await app.fetch(`/v1/workspace/assets/${deck}/trash`, post({}))).status).toBe(200);
    expect((await app.fetch(`/v1/workspace/assets/${deck}`, { method: 'DELETE' })).status).toBe(204);
    expect(app.store.docVersions.documents.has(deck)).toBe(false);
  });
});
