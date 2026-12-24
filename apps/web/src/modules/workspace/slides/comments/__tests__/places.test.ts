import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import { createDeckModel } from '../../model/createDeckModel';
import type { DeckModel } from '../../model/deckModel';
import { slidesOf } from '../../screen/__tests__/support';
import { anchorFor, inDeckOrder, quoted, whereName } from '../places';

const deck = () => createDeckModel(new Y.Doc(), { textOrigin: 'test' });

/** Words put into the first paragraph of a box. */
function type(model: DeckModel, page: string, element: string, words: string): void {
  (model.body({ page, element })!.get(0) as Y.XmlElement).insert(0, [new Y.XmlText(words)]);
}

const titleOf = (model: DeckModel, page = 's1') => model.page(page)!.elements.find((element) => element.from === 'slide' && element.placeholder === 'centerTitle')!.id;

describe('where a new comment goes', () => {
  it('is the box whose text is open, else the one selected object, else the slide', () => {
    const model = deck();
    model.actions.addText('s1', [0, 0, 100, 100]);
    const [first, second] = model.page('s1')!.elements.filter((element) => element.from === 'slide');
    const page = model.page('s1')!;
    expect(anchorFor(page, [first.id], null).elementId).toBe(first.id);
    expect(anchorFor(page, [first.id], second.id).elementId).toBe(second.id);
    expect(anchorFor(page, [], null).elementId).toBe(null);
    expect(anchorFor(page, [first.id, second.id], null).elementId).toBe(null);
  });

  it('quotes the words of the object, or the title of the slide, and nothing when there are none', () => {
    const model = deck();
    const box = model.actions.addText('s1', [0, 0, 100, 100]) as string;
    const shape = model.actions.addShape('s1', 'rect', [0, 0, 100, 100]) as string;
    expect(anchorFor(model.page('s1')!, [], null).quotedText).toBe(null);
    expect(anchorFor(model.page('s1')!, [shape], null).quotedText).toBe(null);
    type(model, 's1', box, 'Numbers for the board');
    type(model, 's1', titleOf(model), 'Quarter review');
    expect(anchorFor(model.page('s1')!, [box], null)).toStrictEqual({ pageId: 's1', elementId: box, quotedText: 'Numbers for the board' });
    expect(anchorFor(model.page('s1')!, [], null).quotedText).toBe('Quarter review');
  });

  it('cuts a quote at 500 whole characters and keeps no control character', () => {
    expect(quoted(`a\u0001b\n${'😀'.repeat(600)}`)).toBe(`ab\n${'😀'.repeat(497)}`);
    expect(quoted('  \n\t ')).toBe(null);
  });

  it('is named by the kind of the object and the number of the slide', () => {
    const model = deck();
    slidesOf(3)(model);
    const third = model.slides()[2].id;
    const box = model.actions.addText(third, [0, 0, 100, 100]) as string;
    expect(whereName(model.page(third)!, null)).toBe('Slide 3');
    expect(whereName(model.page(third)!, box)).toBe('Text box on slide 3');
  });
});

describe('the order of the threads', () => {
  it('follows the slides, then the slide itself before its objects from back to front, then age, and puts what is gone last', () => {
    const model = deck();
    slidesOf(2)(model);
    const second = model.slides()[1].id;
    const back = model.actions.addShape(second, 'rect', [0, 0, 100, 100]) as string;
    const front = model.actions.addText(second, [0, 0, 100, 100]) as string;
    const thread = (id: string, pageId: string, elementId: string | null, createdAt: string) => ({ id, anchor: { pageId, elementId }, createdAt });
    const threads = [
      thread('lost-slide', 'sZZ', null, '2026-01-01'),
      thread('front', second, front, '2026-01-01'),
      thread('lost-object', 's1', 'eZZ', '2025-12-01'),
      thread('back-late', second, back, '2026-01-03'),
      thread('back-early', second, back, '2026-01-02'),
      thread('slide-two', second, null, '2026-01-09'),
      thread('slide-one', 's1', null, '2026-01-09'),
    ];
    const placed = inDeckOrder(threads, model.slides(), model.page);
    expect(placed.map((each) => each.thread.id)).toStrictEqual(['slide-one', 'slide-two', 'back-early', 'back-late', 'front', 'lost-object', 'lost-slide']);
    expect(placed.map((each) => each.where)).toStrictEqual([
      'Slide 1',
      'Slide 2',
      'Shape on slide 2',
      'Shape on slide 2',
      'Text box on slide 2',
      'Object on slide 1',
      'Removed slide',
    ]);
    expect(placed.map((each) => each.gone)).toStrictEqual([null, null, null, null, null, 'The object was removed', 'The slide was removed']);
  });
});
