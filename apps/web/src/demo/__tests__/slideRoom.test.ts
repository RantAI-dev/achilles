// Two people on one deck in the demo, on its document socket.
import { afterEach, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { demo, JORDAN, share, stateOf, until } from './sheetSocketSupport';
import { closeAllSockets, join, type Member, modelOf, newDeck, TEXT } from './slideSocketSupport';

afterEach(closeAllSockets);

/** A new deck, its owner on the socket, and Jordan with `role` on it. */
async function shared(role: 'viewer' | 'commenter' | 'editor') {
  const app = demo();
  const deck = await newDeck(app);
  await share(app, deck, role);
  const owner = await join(app, deck);
  const jordan = await join(app, deck, { as: JORDAN });
  return { app, deck, owner, jordan };
}

const kinds = (member: Member | ReturnType<typeof modelOf>) => {
  const model = 'model' in member ? member.model : member;
  return model.page('s1')!.elements.filter((element) => element.from === 'slide').map((element) => element.kind);
};
const order = (member: Member) => member.model.slides().map((slide) => slide.id);
const box = (member: Member, id: string) => member.model.page('s1')!.elements.find((element) => element.id === id);
const words = (member: Member, id: string) => member.model.body({ page: 's1', element: id })!.toString();

describe('two people on one deck', () => {
  test('both may start an empty deck at once, each with the seed, and there is one deck', async () => {
    const { app, deck, owner, jordan } = await shared('editor');
    expect([owner.role(), jordan.role()]).toEqual(['editor', 'editor']);
    await Promise.all([
      owner.act((model) => model.actions.addText('s1', [0, 0, 1000, 1000])),
      jordan.act((model) => model.actions.addShape('s1', 'ellipse', [2000, 0, 1000, 1000])),
    ]);
    expect([owner.closed, jordan.closed]).toStrictEqual([null, null]);
    await until('both seen', () => kinds(owner).length === 4 && kinds(jordan).length === 4);
    const stored = modelOf(await stateOf(app, deck));
    expect([stored.slides().map((slide) => slide.id), stored.layouts().length, kinds(stored).sort()]).toEqual([
      ['s1'],
      6,
      ['shape', 'text', 'text', 'text'],
    ]);
  });

  test('one moves a box while the other types in it', async () => {
    const { app, deck, owner, jordan } = await shared('editor');
    let id = '';
    await owner.act((model) => (id = model.actions.addText('s1', [0, 0, 1000, 1000]) as string));
    await until('the box seen', () => box(jordan, id) !== undefined);
    await Promise.all([
      owner.act((model) => model.actions.place('s1', new Map([[id, { frame: [500, 600, 1000, 1000], rot: 0, flip: null }]]))),
      jordan.act((model, doc) => {
        const paragraph = model.body({ page: 's1', element: id })!.get(0) as Y.XmlElement;
        doc.transact(() => paragraph.insert(0, [new Y.XmlText('Agenda')]), TEXT);
      }),
    ]);
    await until('both seen', () => words(owner, id).includes('Agenda') && box(jordan, id)!.frame[0] === 500);
    const stored = modelOf(await stateOf(app, deck));
    expect(stored.page('s1')!.elements.find((element) => element.id === id)!.frame).toEqual([500, 600, 1000, 1000]);
    expect(stored.body({ page: 's1', element: id })!.toString()).toContain('Agenda');
    expect([owner.closed, jordan.closed]).toStrictEqual([null, null]);
  });

  test('both insert a slide at the same place, and see one order', async () => {
    const { app, deck, owner, jordan } = await shared('editor');
    await owner.act((model) => model.actions.setSlideName('s1', 'Start'));
    await until('seen', () => jordan.model.slides()[0]?.name === 'Start');
    await Promise.all([owner.act((model) => model.actions.addSlide('s1')), jordan.act((model) => model.actions.addSlide('s1'))]);
    await until('three slides each', () => order(owner).length === 3 && order(jordan).length === 3);
    expect(order(owner)).toStrictEqual(order(jordan));
    expect(modelOf(await stateOf(app, deck)).slides().map((slide) => slide.id)).toStrictEqual(order(owner));
    expect([owner.closed, jordan.closed]).toStrictEqual([null, null]);
  });

  test('a forbidden value closes its sender, is not stored, and the other goes on', async () => {
    const { app, deck, owner, jordan } = await shared('editor');
    await owner.act((model) => model.actions.setSlideName('s1', 'Start'));
    await until('seen', () => jordan.model.slides()[0]?.name === 'Start');
    const before = await stateOf(app, deck);
    const updates = owner.count('update');
    (jordan.doc.getMap('pages').get('s1') as Y.Map<unknown>).set('hidden', 'yes');
    await jordan.ends(4400);
    expect(jordan.errors()).toEqual(['invalid_request']);
    expect(await stateOf(app, deck)).toEqual(before);
    await owner.act((model) => model.actions.setSlideName('s1', 'Still here'));
    expect([owner.closed, owner.count('update')]).toStrictEqual([null, updates]);
    expect(modelOf(await stateOf(app, deck)).slides()[0]!.name).toBe('Still here');
  });

  test.each(['viewer', 'commenter'] as const)('a %s reads and may not write', async (role) => {
    const { app, deck, owner, jordan } = await shared(role);
    expect(jordan.role()).toBe(role);
    await owner.act((model) => model.actions.setSlideName('s1', 'Start'));
    await until('seen', () => jordan.model.slides()[0]?.name === 'Start');
    const before = await stateOf(app, deck);
    jordan.doc.getMap('pages').set('other', new Y.Map());
    await jordan.ends(4403);
    expect(jordan.errors()).toEqual(['permission_denied']);
    expect(await stateOf(app, deck)).toEqual(before);
    expect(owner.closed).toBeNull();
  });
});
