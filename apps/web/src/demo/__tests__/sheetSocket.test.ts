// Two people on one sheet in the demo, on its document socket. What any client sees of the server's
// socket is in tests/contract/crdt-sheet.contract.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { listDocumentVersions, nameLiveVersion, restoreVersion } from '../../api/clients/docVersions';
import { cellsOf, closeAllSockets, demo, JORDAN, join, type Member, modelOf, newSheet, post, share, stateOf, until } from './sheetSocketSupport';

afterEach(closeAllSockets);

/** A new sheet, its owner on the socket, and Jordan with `role` on it. */
async function shared(role: 'viewer' | 'commenter' | 'editor') {
  const app = demo();
  const sheet = await newSheet(app);
  const grant = await share(app, sheet, role);
  const owner = await join(app, sheet);
  await owner.write(1, 1, 'Item');
  const jordan = await join(app, sheet, { as: JORDAN });
  return { app, sheet, grant, owner, jordan };
}

const sees = (member: Member, count: number) => until(`${count} cells seen`, () => cellsOf(member.model).length === count);
const storedCells = async (app: ReturnType<typeof demo>, sheet: string) => cellsOf(modelOf(await stateOf(app, sheet)));

describe('two people on one sheet', () => {
  test('each sees what the other writes, and the state holds both', async () => {
    const { app, sheet, owner, jordan } = await shared('editor');
    expect([owner.role(), jordan.role()]).toEqual(['editor', 'editor']);
    await sees(jordan, 1);
    await jordan.write(2, 1, 42);
    await owner.write(2, 2, true);
    await sees(owner, 3);
    await sees(jordan, 3);
    const cells = [
      [1, 1, 'Item'],
      [2, 1, 42],
      [2, 2, true],
    ];
    expect(cellsOf(owner.model)).toEqual(cells as never);
    expect(cellsOf(jordan.model)).toEqual(cells as never);
    expect(await storedCells(app, sheet)).toEqual(cells as never);
  });

  test('both may start an empty sheet, each with the seed', async () => {
    const app = demo();
    const sheet = await newSheet(app);
    await share(app, sheet, 'editor');
    const owner = await join(app, sheet);
    const jordan = await join(app, sheet, { as: JORDAN });
    // Neither has heard of the other's write when it makes its own.
    const first = owner.write(1, 1, 'Mine');
    const second = jordan.write(1, 2, 'Theirs');
    await Promise.all([first, second]);
    expect([owner.closed, jordan.closed]).toEqual([null, null]);
    await sees(owner, 2);
    expect((await storedCells(app, sheet)).map(([, , content]) => content)).toEqual(['Mine', 'Theirs']);
  });

  test('a refused update closes its sender and reaches nobody', async () => {
    const { app, sheet, owner, jordan } = await shared('editor');
    const before = await stateOf(app, sheet);
    const updates = owner.count('update');
    jordan.doc.getMap('settings').set('theme', 'dark');
    await jordan.ends(4400);
    expect(jordan.errors()).toEqual(['invalid_request']);
    expect(await stateOf(app, sheet)).toEqual(before);
    await owner.write(1, 2, 'Still here');
    expect([owner.closed, owner.count('update')]).toEqual([null, updates]);
  });

  test.each(['viewer', 'commenter'] as const)('a %s reads and may not write', async (role) => {
    const { app, sheet, owner, jordan } = await shared(role);
    expect(jordan.role()).toBe(role);
    await owner.write(1, 2, 'Later');
    await sees(jordan, 2);
    const before = await stateOf(app, sheet);
    await jordan.write(4, 4, 'no');
    await jordan.ends(4403);
    expect(jordan.errors()).toEqual(['permission_denied']);
    expect(await stateOf(app, sheet)).toEqual(before);
    expect(owner.closed).toBeNull();
  });

  test('a restore closes both, and they edit again from the restored sheet', async () => {
    const { app, sheet, owner, jordan } = await shared('editor');
    const first = await nameLiveVersion(app.transport, sheet, 'First');
    await jordan.write(2, 1, 'After');
    await restoreVersion(app.transport, sheet, first.id, 1);
    await owner.ends(4409);
    await jordan.ends(4409);
    expect((await listDocumentVersions(app.transport, sheet)).generation).toBe(2);

    const back = await join(app, sheet, { generation: 2 });
    const other = await join(app, sheet, { as: JORDAN, generation: 2 });
    expect(cellsOf(back.model)).toEqual([[1, 1, 'Item']]);
    await other.write(3, 1, 'Again');
    await sees(back, 2);
  });
});

describe('access to a sheet that is open', () => {
  test('a grant taken away closes that person only', async () => {
    const { app, grant, owner, jordan } = await shared('editor');
    expect((await app.fetch(grant, { method: 'DELETE' })).status).toBe(204);
    await jordan.ends(4403);
    await owner.write(1, 2, 'Still here');
    expect(owner.closed).toBeNull();
  });

  test('an editor made a viewer is closed, and comes back to read', async () => {
    const { app, sheet, grant, jordan } = await shared('editor');
    const patch = { ...post({ role: 'viewer' }), method: 'PATCH' };
    expect((await app.fetch(grant, patch)).status).toBe(200);
    await jordan.ends(4403);
    expect((await join(app, sheet, { as: JORDAN })).role()).toBe('viewer');
  });

  test('a sheet moved to the trash closes its sockets', async () => {
    const { app, sheet, owner, jordan } = await shared('editor');
    expect((await app.fetch(`/v1/workspace/assets/${sheet}/trash`, post({}))).status).toBe(200);
    await owner.ends(4403);
    await jordan.ends(4403);
  });
});
