// What the Slides screen itself sends is taken. Two members act and undo at random, their updates reach
// the room late and mixed with each other's, and reach the other member later still.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { box, layout, master, slide, text } from '../../modules/workspace/slides/model/__tests__/cases';
import { checkUpdate } from '../../modules/workspace/slides/model/__tests__/checkUpdate';
import { copyOf, docOf, paragraphOf } from '../../modules/workspace/slides/model/__tests__/docOf';
import { RICH } from '../../modules/workspace/slides/model/__tests__/docs';
import { modelOf, TEXT_ORIGIN } from '../../modules/workspace/slides/model/__tests__/modelOf';
import { seeded } from '../../modules/workspace/slides/model/__tests__/random';
import { createServerDoc } from '../documentRules';
import { slideRules } from '../slideRules';
import { BLOB, CONTEXT, takes } from './slideRulesSupport';

type Member = ReturnType<typeof modelOf> & { pushed: number; inbox: Uint8Array[] };

function chooser(seed: number) {
  const random = seeded(seed);
  const under = (n: number) => Number(random() % BigInt(Math.max(n, 1)));
  const one = <T>(items: readonly T[]): T | undefined => items[under(items.length)];
  const some = <T>(items: readonly T[]): T[] => items.filter(() => under(3) === 0).concat(one(items) ?? []);
  const frame = () => [under(1_000_000), under(1_000_000), under(1_000_000), under(1_000_000)] as const;
  return { under, one, some, frame };
}
type Chooser = ReturnType<typeof chooser>;

/** Text of a box, a cell or the notes, as the text editor writes it. */
function type({ doc, model }: Member, pick: Chooser): void {
  const slideId = pick.one(model.slides())?.id;
  if (!slideId) return;
  const elements = model.page(slideId)!.elements.filter((element) => element.from === 'slide' && (element.kind === 'text' || element.kind === 'shape'));
  const element = pick.one(elements);
  const body = model.body(element && pick.under(4) > 0 ? { page: slideId, element: element.id } : { page: slideId, notes: true });
  if (!body || body.length === 0) return;
  doc.transact(() => {
    const paragraph = body.get(pick.under(body.length)) as Y.XmlElement;
    const words = paragraph.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText);
    const what = pick.under(6);
    if (what === 0) body.insert(pick.under(body.length) + 1, [paragraphOf({ content: ['new', { el: 'hardBreak' }] })]);
    else if (what === 1 && words && words.length > 0) words.delete(pick.under(words.length), 1);
    else if (what === 2) paragraph.setAttribute('align', pick.one(['left', 'center', 'right'])!);
    else if (what === 3 && words && words.length > 0) words.format(0, words.length, { italic: pick.one([{}, { off: true }, null]) });
    else if (words) words.insert(pick.under(words.length + 1), 'ab', pick.under(2) === 0 ? { bold: {} } : {});
    else paragraph.insert(0, [new Y.XmlText('ab')]);
  }, TEXT_ORIGIN);
}

/** Every action of the screen, and typing, undo and redo. */
function moves(member: Member, pick: Chooser): Record<string, () => unknown> {
  const { model, actions, history } = member;
  const slides = model.slides().map((found) => found.id);
  const at = pick.one(slides) ?? 's1';
  const own = model.page(at)?.elements.filter((element) => element.from === 'slide').map((element) => element.id) ?? [];
  const formats = [
    { fill: null },
    { fill: { type: 'none' as const } },
    { stroke: null },
    { geom: 'ellipse' },
    { geom: 'bentConnector2' },
    { adjust: [pick.under(5)] },
    { vAlign: 'bottom' as const },
    { inset: [1, 2, 3, 4] as const },
    { fit: 'grow' as const },
    { ends: ['none', 'arrow'] as const },
    { crop: [0, 0, 1000, 1000] as const },
    { alpha: 50_000 },
    { link: { href: 'https://example.org/a' } },
    { alt: 'A chart' },
    { name: 'Named' },
  ];
  return {
    addSlide: () => actions.addSlide(pick.under(3) === 0 ? null : at, pick.one(model.layouts())?.id),
    duplicateSlides: () => actions.duplicateSlides(pick.under(3) === 0 ? pick.some(slides) : [at]),
    deleteSlides: () => actions.deleteSlides([at]),
    moveSlides: () => actions.moveSlides(pick.some(slides), pick.under(3) === 0 ? null : (pick.one(slides) ?? null)),
    setHidden: () => actions.setHidden(pick.some(slides), pick.under(2) === 0),
    setSlideName: () => actions.setSlideName(at, pick.one(['One', 'Two', ''])!),
    setTransition: () => actions.setTransition([at], pick.one([null, { type: 'fade' as const }, { type: 'push' as const, ms: 900 }])!),
    addText: () => actions.addText(at, pick.frame()),
    addShape: () => actions.addShape(at, pick.one(['rect', 'ellipse', 'star5'])!, pick.frame()),
    addLine: () => actions.addLine(at, pick.one(['straight', 'bentConnector3'])!, pick.frame(), pick.one([null, 'h' as const])!),
    addImage: () => actions.addImage(at, { src: `/v1/blobs/${BLOB(1 + pick.under(3))}`, width: 4, height: 3 }, pick.frame()),
    duplicate: () => actions.duplicate(at, pick.some(own), [pick.under(100), pick.under(100)]),
    remove: () => actions.remove(at, pick.some(own)),
    place: () =>
      actions.place(at, new Map(pick.some(own).map((id) => [id, { frame: pick.frame(), rot: pick.under(3) * 60_000, flip: pick.one([null, 'v' as const])! }]))),
    format: () => actions.format(at, pick.some(own), pick.one(formats)!),
    type: () => type(member, pick),
    undo: () => history.undo(),
    redo: () => history.redo(),
    cut: () => history.cut(),
  };
}

const read = ({ doc }: Member) => [doc.getMap('settings').toJSON(), doc.getMap('images').toJSON(), doc.getMap('pages').toJSON()];

/** Runs a session over `start` and gives back the names of the moves that sent something. */
function session(start: () => Y.Doc, seed: number): Set<string> {
  const pick = chooser(seed);
  const first = start();
  const room = createServerDoc();
  Y.applyUpdate(room, Y.encodeStateAsUpdate(first));
  const check = slideRules.open(room, CONTEXT);
  const members: Member[] = [0, 1].map((index) => ({ ...modelOf(copyOf(first), seed * 2 + index), pushed: 0, inbox: [] }));
  const used = new Set<string>();

  /** The oldest update of a member that has not reached the room. */
  const push = (from: Member) => {
    const update = from.sent[from.pushed];
    if (!update) return;
    from.pushed += 1;
    expect(check.takes(update)).toBe(true);
    Y.applyUpdate(room, update);
    members.find((member) => member !== from)!.inbox.push(update);
  };
  const pull = (member: Member) => {
    const update = member.inbox.shift();
    if (update) Y.applyUpdate(member.doc, update, 'remote');
  };

  for (let step = 0; step < 200; step++) {
    const member = pick.one(members)!;
    const what = pick.under(5);
    if (what === 0) push(member);
    else if (what === 1) pull(member);
    else {
      const all = moves(member, pick);
      const name = pick.one(Object.keys(all))!;
      const before = member.sent.length;
      all[name]();
      if (member.sent.length > before) used.add(name);
    }
    if (pick.under(60) === 0) member.model.noteSynced();
  }
  while (members.some((member) => member.pushed < member.sent.length || member.inbox.length > 0)) {
    for (const member of members) {
      push(member);
      pull(member);
    }
  }

  expect(read(members[0])).toEqual(read(members[1]));
  expect([room.getMap('pages').toJSON(), room.getMap('images').toJSON()]).toEqual([read(members[0])[2], read(members[0])[1]]);
  check.destroy();
  members.forEach((member) => member.model.destroy());
  room.destroy();
  return used;
}

describe('two members at work', () => {
  const used = new Set<string>();
  const collect = (names: Set<string>) => names.forEach((name) => used.add(name));

  // Both start on an empty deck, so that each may send the first content.
  for (const seed of [1, 2, 3, 4]) test(`on a new deck, seed ${seed}`, () => collect(session(() => new Y.Doc(), seed)));
  // Tables, groups and placeholders come with an import, not with an action.
  for (const seed of [5, 6]) test(`on a deck with a table, seed ${seed}`, () => collect(session(() => docOf(RICH), seed)));

  test('took every action of the screen, and typing, undo and redo', () => {
    const all = Object.keys(moves({ ...modelOf(), pushed: 0, inbox: [] }, chooser(1))).filter((name) => name !== 'cut');
    expect(all.filter((name) => !used.has(name))).toStrictEqual([]);
  });
});

const DECK_TABLE = { kind: 'table', pos: 'W', frame: [0, 0, 5, 5], rows: { r: { pos: 'V', size: 1 } }, cols: { c: { pos: 'V', size: 1 } }, cells: { 'r:c:a': {} } };
const DECK = {
  images: { i: [`/v1/blobs/${BLOB(1)}`, 1, 1] },
  pages: { m: master, l: layout, s: { ...slide, elements: { a: box('A'), t: text(['body', 0]), g: DECK_TABLE } } },
};

describe('an update that the checker of the model calls right', () => {
  type Shared = Y.Map<unknown>;
  const held = (doc: Y.Doc) => {
    const page = doc.getMap<Shared>('pages').get('s')!;
    const elements = page.get('elements') as Y.Map<Shared>;
    return { doc, page, elements, a: elements.get('a')!, body: elements.get('t')!.get('body') as Y.XmlFragment };
  };
  const cases: [string, (deck: ReturnType<typeof held>) => void][] = [
    ['sets and clears values', ({ a, page }) => {
      a.set('frame', [1, 1, 5, 5]);
      a.set('fill', { type: 'none' });
      a.delete('frame');
      a.set('frame', [2, 2, 5, 5]);
      page.set('name', 'Named');
      page.set('hidden', true);
    }],
    ['types text with marks and a paragraph attribute', ({ body }) => {
      const words = new Y.XmlText();
      (body.get(0) as Y.XmlElement).insert(0, [words]);
      words.insert(0, 'hello', { bold: {}, size: { value: 1800 }, link: { href: 'https://example.org/a' } });
      (body.get(0) as Y.XmlElement).setAttribute('align', 'center');
      body.insert(1, [paragraphOf({ content: ['more', { el: 'hardBreak' }] })]);
    }],
    ['removes a paragraph', ({ body }) => {
      body.insert(1, [paragraphOf({ content: ['more'] })]);
      body.delete(0, 1);
    }],
    ['empties a body', ({ body }) => body.delete(0, 1)],
  ];

  for (const [name, edit] of cases) {
    test(`is taken: ${name}`, () => {
      const before = docOf(DECK);
      const writer = copyOf(before);
      const sent: Uint8Array[] = [];
      writer.on('update', (update: Uint8Array) => sent.push(update));
      writer.transact(() => edit(held(writer)));
      expect(checkUpdate(before, sent[0])).toStrictEqual([]);
      expect(takes(before, sent[0])).toBe(true);
    });
  }
});
