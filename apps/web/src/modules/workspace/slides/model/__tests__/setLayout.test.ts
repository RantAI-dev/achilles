// A slide under another layout.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { elementOf } from './docOf';
import { modelOf, seededDoc, TEXT_ORIGIN, type Shared } from './modelOf';

// The frames of the seed's placeholders.
const TITLE = [838_200, 365_125, 10_515_600, 1_325_563];
const BODY = [838_200, 1_825_625, 10_515_600, 4_351_338];
const LEFT = [838_200, 1_825_625, 5_181_600, 4_351_338];
const RIGHT = [6_172_200, 1_825_625, 5_181_600, 4_351_338];

function onSlide(layout?: string, doc = seededDoc()) {
  const made = modelOf(doc);
  const slide = layout ? (made.actions.addSlide('s1', layout) as string) : 's1';
  made.history.cut();
  /** The elements of the slide that are not deleted, by role. */
  const byRole = () =>
    new Map(
      [...made.elementsOf(slide)]
        .filter(([, map]) => map.get('deleted') !== true)
        .map(([id, map]) => {
          const ph = map.get('ph') as [string, number] | undefined;
          return [ph ? `${ph[0]} ${ph[1]}` : id, { id, map }];
        }),
    );
  const roles = () => [...byRole().keys()].sort();
  const frames = () =>
    Object.fromEntries(
      [...byRole()].map(([role, { id }]) => [role, made.model.page(slide)!.elements.find((found) => found.id === id)!.frame]),
    );
  const write = (role: string, words: string) => {
    const body = byRole().get(role)!.map.get('body') as Y.XmlFragment;
    made.doc.transact(() => {
      const text = new Y.XmlText();
      (body.get(0) as Y.XmlElement).insert(0, [text]);
      text.insert(0, words);
    }, TEXT_ORIGIN);
    made.history.cut();
  };
  const parent = () => made.pages.get(slide)!.get('parent');
  return { ...made, slide, byRole, roles, frames, write, parent };
}

describe('a new layout', () => {
  test('placeholders stay by role and family and take their places from it, in one step', () => {
    const { actions, history, slide, roles, frames, write, parent, byRole } = onSlide();
    write('subtitle 1', 'Why');
    const before = frames();
    actions.setLayout([slide], 'l2');
    expect(parent()).toBe('l2');
    expect(roles()).toEqual(['centerTitle 0', 'subtitle 1']);
    expect(frames()).toEqual({ 'centerTitle 0': TITLE, 'subtitle 1': BODY });
    expect(byRole().get('subtitle 1')!.map.has('frame')).toBe(false);
    history.undo();
    expect([parent(), frames()]).toEqual(['l1', before]);
    history.redo();
    expect(parent()).toBe('l2');
  });

  test('a placeholder it has and the slide has not is added, empty and below the rest', () => {
    const { model, actions, history, slide, roles, frames, byRole } = onSlide();
    const box = actions.addShape(slide, 'rect', [1, 2, 3, 4]) as string;
    history.cut();
    actions.setLayout([slide], 'l4');
    expect(roles()).toEqual(['centerTitle 0', 'object 2', 'subtitle 1', box].sort());
    expect(frames()['object 2']).toEqual(RIGHT);
    expect(frames()['subtitle 1']).toEqual(LEFT);
    const added = byRole().get('object 2')!;
    expect([added.map.get('kind'), added.map.has('frame'), (added.map.get('body') as Y.XmlFragment).length]).toEqual(['text', false, 1]);
    expect(model.page(slide)!.elements.filter((found) => found.from === 'slide')[0].id).toBe(added.id);
    history.undo();
    expect(roles()).toEqual(['centerTitle 0', 'subtitle 1', box].sort());
    history.redo();
    expect(roles()).toHaveLength(4);
  });

  test('a placeholder it has no room for goes when nothing was done with it', () => {
    const { actions, history, slide, roles } = onSlide('l4');
    actions.setLayout([slide], 'l5');
    expect(roles()).toEqual(['title 0']);
    history.undo();
    expect(roles()).toEqual(['object 1', 'object 2', 'title 0']);
  });

  test('one that was written in stays, where it was', () => {
    const { actions, history, slide, roles, frames, byRole, write } = onSlide('l4');
    write('object 2', 'Kept');
    actions.setLayout([slide], 'l2');
    expect(roles()).toEqual(['object 1', 'object 2', 'title 0']);
    expect(frames()).toEqual({ 'title 0': TITLE, 'object 1': BODY, 'object 2': RIGHT });
    expect(byRole().get('object 2')!.map.get('frame')).toEqual(RIGHT);
    history.undo();
    expect(byRole().get('object 2')!.map.has('frame')).toBe(false);
    expect(frames()['object 1']).toEqual(LEFT);
  });

  test('one that was moved or formatted stays too', () => {
    const { actions, slide, roles, byRole, frames } = onSlide('l4');
    actions.place(slide, new Map([[byRole().get('object 1')!.id, { frame: [5, 6, 7, 8], rot: 0, flip: null }]]));
    actions.format(slide, [byRole().get('object 2')!.id], { fill: { type: 'none' } });
    actions.setLayout([slide], 'l5');
    expect(roles()).toEqual(['object 1', 'object 2', 'title 0']);
    expect(frames()).toEqual({ 'title 0': TITLE, 'object 1': [5, 6, 7, 8], 'object 2': RIGHT });
  });

  test('footers of a slide are left as they are', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    elements.set('foot', elementOf({ kind: 'text', ph: ['footer', 3], pos: 'z' }) as Shared);
    const { actions, slide, byRole } = onSlide(undefined, doc);
    actions.setLayout([slide], 'l6');
    expect([...byRole().keys()]).toEqual(['footer 3']);
    expect(byRole().get('footer 3')!.map.has('frame')).toBe(false);
  });

  test('the same layout brings back what was removed, and else writes nothing', () => {
    const { actions, history, sent, slide, roles, byRole } = onSlide();
    const written = sent.length;
    actions.setLayout([slide], 'l1');
    actions.setLayout([slide], 'nothing');
    actions.setLayout([slide], 'm');
    actions.setLayout(['nothing'], 'l2');
    actions.setLayout([], 'l2');
    expect([sent.length, history.canUndo]).toEqual([written, false]);
    actions.remove(slide, [byRole().get('subtitle 1')!.id]);
    actions.setLayout([slide], 'l1');
    expect(roles()).toEqual(['centerTitle 0', 'subtitle 1']);
  });

  test('several slides change in one step', () => {
    const { actions, history, model, slide } = onSlide('l2');
    actions.setLayout(['s1', slide], 'l5');
    expect(model.slides().map((found) => found.layout)).toEqual(['l5', 'l5']);
    history.undo();
    expect(model.slides().map((found) => found.layout)).toEqual(['l1', 'l2']);
  });

  test('more placeholders than there is room for are refused, and nothing is written', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    doc.transact(() => {
      elements.delete('title');
      elements.delete('sub');
      for (let at = 0; at < 498; at++) elements.set(`e${at}`, elementOf({ kind: 'line', pos: 'V', frame: [0, 0, 1, 1] }) as Shared);
    });
    const { actions, sent, parent } = onSlide(undefined, doc);
    const written = sent.length;
    expect(actions.setLayout(['s1'], 'l4')).toEqual({ refused: 'pageElements' });
    expect([sent.length, parent()]).toEqual([written, 'l1']);
  });
});
