// Two people do things at random, offline and online by turns. Every update either sends keeps the
// contract, no document ever lacks something it must have, and after each exchange both read the same.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { TableBox } from '../../deck';
import type { ColorScheme, Fonts } from '../keyValues';
import { checkUpdate } from './checkUpdate';
import { copyOf, paragraphOf } from './docOf';
import { modelOf, seededDoc, TEXT_ORIGIN } from './modelOf';
import { seeded } from './random';

type Person = ReturnType<typeof modelOf>;
const BLOB = '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';

function makeChooser(seed: number) {
  const random = seeded(seed);
  const under = (n: number) => Number(random() % BigInt(Math.max(n, 1)));
  const one = <T>(items: readonly T[]): T | undefined => items[under(items.length)];
  const some = <T>(items: readonly T[]): T[] => items.filter(() => under(3) === 0).concat(one(items) ?? []);
  const frame = () => [under(1_000_000), under(1_000_000), under(1_000_000), under(1_000_000)] as const;
  return { under, one, some, frame };
}
type Chooser = ReturnType<typeof makeChooser>;

/** A change to the text of a box or to notes, as the text editor makes it. It never removes a paragraph. */
function type({ doc, model }: Person, pick: Chooser): void {
  const slide = pick.one(model.slides())?.id;
  if (!slide) return;
  const element = pick.one(model.page(slide)!.elements.filter((found) => found.from === 'slide' && (found.kind === 'text' || found.kind === 'shape' || found.kind === 'table')));
  const cell = element?.kind === 'table' ? (pick.one(element.cells.flatMap((found) => found.bodies))?.key ?? undefined) : undefined;
  const body = model.body(element && pick.under(4) > 0 ? { page: slide, element: element.id, cell } : { page: slide, notes: true });
  if (!body) return;
  doc.transact(() => {
    const paragraph = body.get(pick.under(body.length)) as Y.XmlElement;
    if (!paragraph) return;
    const text = paragraph.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText);
    const what = pick.under(5);
    if (what === 0) {
      const made = new Y.XmlElement('paragraph');
      made.insert(0, [new Y.XmlText('new line')]);
      body.insert(pick.under(body.length) + 1, [made]);
    } else if (what === 1 && text && text.length > 0) text.delete(pick.under(text.length), 1);
    else if (what === 2) paragraph.setAttribute('align', pick.one(['left', 'center', 'right'])!);
    else if (text) text.insert(pick.under(text.length + 1), 'ab', pick.under(2) === 0 ? { bold: {} } : {});
    else paragraph.insert(0, [new Y.XmlText('ab')]);
  }, TEXT_ORIGIN);
}

/** How many presses of each kind did something, to see that the two do take steps back. */
type Pressed = { undo: number; redo: number };

function press(person: Person, kind: keyof Pressed, pressed: Pressed): void {
  if (person.history[kind]() === true) pressed[kind] += 1;
}

const themeOf = ({ pages }: Person) => {
  const master = pages.get('m')!;
  return { colors: master.get('colors') as ColorScheme, fonts: master.get('fonts') as Fonts };
};

/** Something done to one table of a slide. */
function onTable(person: Person, slide: string, pick: Chooser): void {
  const { doc, model, actions } = person;
  const box = pick.one((model.page(slide)?.elements ?? []).filter((found): found is TableBox => found.kind === 'table' && found.from === 'slide'));
  if (!box) return;
  const row = () => pick.one(box.rows)?.id ?? '';
  const col = () => pick.one(box.cols)?.id ?? '';
  const area = { from: [row(), col()], to: [row(), col()] } as const;
  const line = { type: 'solid' as const, color: { c: 'tx1' }, width: 12_700 };
  /** Writes lines into the two cells of the area and merges them, which joins the texts. */
  const mergeWritten = () => {
    // Two corners that are not the same cell, so that there is something to merge.
    const from = [row(), col()] as const;
    const others = box.rows.flatMap((r) => box.cols.map((c) => [r.id, c.id] as const)).filter(([r, c]) => r !== from[0] || c !== from[1]);
    const to = pick.one(others) ?? from;
    for (const at of [from, to]) {
      const cell = actions.cellForTyping(slide, box.id, at[0], at[1]);
      const body = typeof cell === 'string' ? model.body({ page: slide, element: box.id, cell }) : null;
      if (!body) continue;
      doc.transact(() => body.push([paragraphOf({ content: ['of a cell', ...(pick.under(2) === 0 ? [{ el: 'hardBreak' }] : [])] })]), TEXT_ORIGIN);
    }
    return actions.merge(slide, box.id, { from, to });
  };
  pick.one<() => unknown>([
    mergeWritten,
    mergeWritten,
    () => actions.insertRows(slide, box.id, pick.under(2) === 0 ? row() : null, 1 + pick.under(2)),
    () => actions.insertCols(slide, box.id, pick.under(2) === 0 ? col() : null, 1),
    () => actions.deleteRows(slide, box.id, [row()]),
    () => actions.deleteCols(slide, box.id, [col()]),
    () => actions.sizeRow(slide, box.id, row(), 1 + pick.under(1000)),
    () => actions.sizeCol(slide, box.id, col(), 1 + pick.under(1000)),
    () => actions.formatCells(slide, box.id, area, pick.one([{ fill: null }, { fill: { type: 'none' as const } }, { vAlign: 'middle' as const }, { borderTop: line }])!),
    () => actions.merge(slide, box.id, area),
    () => actions.unmerge(slide, box.id, area),
    () => actions.emptyCells(slide, box.id, area),
    () => actions.setHeaderRow(slide, box.id, pick.under(2) === 0),
    () => actions.cellForTyping(slide, box.id, row(), col()),
  ])!();
}

function act(person: Person, pick: Chooser, pressed: Pressed): void {
  const { model, actions, history } = person;
  const slides = model.slides().map((slide) => slide.id);
  const slide = pick.one(slides) ?? 's1';
  const own = model.page(slide)?.elements.filter((element) => element.from === 'slide').map((element) => element.id) ?? [];
  const moves: (() => unknown)[] = [
    () => actions.addSlide(pick.under(3) === 0 ? null : slide, pick.one(model.layouts())!.id),
    () => actions.duplicateSlides(pick.under(3) === 0 ? pick.some(slides) : [slide]),
    () => actions.deleteSlides([slide]),
    () => actions.moveSlides(pick.some(slides), pick.under(3) === 0 ? null : (pick.one(slides) ?? null)),
    () => actions.setHidden(pick.some(slides), pick.under(2) === 0),
    () => actions.setSlideName(slide, pick.one(['One', 'Two', ''])!),
    () => actions.setLayout(pick.under(3) === 0 ? pick.some(slides) : [slide], pick.one(model.layouts())!.id),
    () => actions.setTransition([slide], pick.one([null, { type: 'fade' as const }, { type: 'push' as const, ms: 900 }])!),
    () => actions.addText(slide, pick.frame()),
    () => actions.addShape(slide, pick.one(['rect', 'ellipse', 'star5'])!, pick.frame()),
    () => actions.addLine(slide, pick.one(['straight', 'bentConnector3'])!, pick.frame(), pick.one([null, 'h' as const])!),
    () => actions.addImage(slide, { src: BLOB, width: 1 + pick.under(3), height: 1 }, pick.frame()),
    () => actions.duplicate(slide, pick.some(own), [pick.under(100), pick.under(100)]),
    () => actions.remove(slide, pick.some(own)),
    () => actions.place(slide, new Map(pick.some(own).map((id) => [id, { frame: pick.frame(), rot: pick.under(3) * 60_000, flip: pick.one([null, 'v' as const])! }]))),
    () =>
      actions.format(slide, pick.some(own), {
        ...pick.one([{ fill: null }, { fill: { type: 'none' as const } }, { geom: 'ellipse' }, { geom: 'bentConnector2' }, { adjust: [pick.under(5)] }, { stroke: null }, { name: 'Named' }, { alt: null }])!,
      }),
    () => actions.order(slide, pick.some(own), pick.one(['front', 'back', 'forward', 'backward'] as const)!),
    () => actions.group(slide, pick.some(own).concat(pick.some(own))),
    () => actions.ungroup(slide, pick.some(own)),
    () => actions.setBackground([pick.one([slide, 'l1', 'm'])!], pick.one([null, { type: 'solid' as const, color: { c: 'accent2' } }])!),
    () => actions.setBackgroundPicture(pick.some(slides).concat('l1'), { src: BLOB, width: 1 + pick.under(3), height: 1 }),
    () => actions.setThemeColors('m', { accent1: pick.one(['#101010', '#202020'])! }),
    () => actions.setThemeFonts('m', { minor: pick.one(['Arial', 'Georgia'])! }),
    () => actions.setTheme('m', { ...themeOf(person), name: pick.one(['Night', null])! }),
    () => actions.setSize(pick.one([[12_192_000, 6_858_000], [9_144_000, 6_858_000]] as const)!),
    () => actions.addTable(slide, 1 + pick.under(3), 1 + pick.under(3), pick.frame()),
    () => onTable(person, slide, pick),
    () => onTable(person, slide, pick),
    () => onTable(person, slide, pick),
    () => onTable(person, slide, pick),
    () => type(person, pick),
    () => type(person, pick),
    () => type(person, pick),
    () => press(person, 'undo', pressed),
    () => press(person, 'undo', pressed),
    () => press(person, 'undo', pressed),
    () => press(person, 'redo', pressed),
    () => press(person, 'redo', pressed),
    () => history.cut(),
  ];
  pick.one(moves)!();
}

/**
 * Both change one thing before either hears of the other, then one and the other take it back, and
 * redo it: what one of the two wrote there lost.
 */
function race(people: Person[], exchange: () => void, pick: Chooser, pressed: Pressed): void {
  exchange();
  const slides = people[0].model.slides().map((slide) => slide.id);
  const slide = pick.one(slides);
  if (!slide) return;
  const own = people[0].model.page(slide)!.elements.filter((element) => element.from === 'slide');
  const element = pick.one(own)?.id;
  const shape = pick.one(own.filter((found) => found.kind === 'shape'))?.id;
  const what = pick.under(3);
  for (const { actions, history } of people) {
    history.cut();
    if (what === 0 && element) actions.place(slide, new Map([[element, { frame: pick.frame(), rot: 0, flip: null }]]));
    else if (what === 1 && shape) actions.format(slide, [shape], { geom: pick.one(['ellipse', 'rect', 'star5', 'star6'])! });
    else actions.moveSlides([slide], pick.one(slides.concat(null as unknown as string))!);
  }
  exchange();
  for (const take of ['undo', 'redo'] as const) {
    for (const person of pick.under(2) === 0 ? people : [...people].reverse()) {
      press(person, take, pressed);
      exchange();
    }
  }
}

/** Everything the model reads, and the document itself. */
const read = ({ doc, model }: Person) => ({
  size: model.size,
  slides: model.slides(),
  layouts: model.layouts(),
  pages: model.slides().map(({ id }) => [model.page(id), model.notes(id)]),
  document: [doc.getMap('settings').toJSON(), doc.getMap('pages').toJSON(), doc.getMap('images').toJSON()],
});

/** Nothing the document holds breaks the contract, whoever wrote which part of it. */
const whole = ({ doc }: Person) => checkUpdate(new Y.Doc(), Y.encodeStateAsUpdate(doc));

describe('two writers', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    test(`seed ${seed}`, () => {
      const pick = makeChooser(seed);
      const start = seededDoc();
      const people = [modelOf(copyOf(start), seed * 2), modelOf(copyOf(start), seed * 2 + 1)];
      const [one, two] = people;
      const send = (from: Person, to: Person) => Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)), 'remote');
      const exchange = () => {
        send(one, two);
        send(two, one);
      };
      const pressed = { undo: 0, redo: 0 };
      for (let round = 0; round < 40; round++) {
        const online = pick.under(2) === 0;
        for (let step = pick.under(8); step >= 0; step--) {
          act(pick.one(people)!, pick, pressed);
          if (online) exchange();
        }
        exchange();
        if (pick.under(3) === 0) race(people, exchange, pick, pressed);
        expect(read(one)).toEqual(read(two));
        expect(whole(one)).toEqual([]);
        if (pick.under(5) === 0) people.forEach((person) => person.model.noteSynced());
      }
      expect(one.sent.length + two.sent.length).toBeGreaterThan(100);
      expect([pressed.undo > 0, pressed.redo > 0]).toStrictEqual([true, true]);
    }, 30_000);
  }
});
