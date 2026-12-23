// Updates put together by hand: shapes no client writes, and resends of what the room holds in part.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { slideRules } from '../slideRules';
import { anyContent, rawUpdate, textValue } from './sheetRulesSupport';
import { change, CONTEXT, copyOf, deck, elementOf, idOf, judged, lineOf, pageOf, runOf, takes } from './slideRulesSupport';

const base = deck();
const WRITER = 43;

type Content = { ref: number; bytes: number[] };
type Entry = [key: string, content: Content];

const word = (value: string) => anyContent(textValue(value));
const whole = (value: number) => [125, value];
const list = (...values: number[][]) => anyContent([117, values.length, ...values.flat()]);
const MAP = { ref: 7, bytes: [1] };
const BODY = { ref: 7, bytes: [4] };

/** A new thing under `parent`, with its keys as they stand; `deleted` are clocks of the keys, from 1. */
function written(parent: string | [number, number], entries: Entry[], deleted: number[] = []): Uint8Array {
  const thing = { parent, key: 'n1', content: MAP };
  const keys = entries.map(([key, content]) => ({ parent: [WRITER, 0] as [number, number], key, content }));
  return rawUpdate(WRITER, 0, [thing, ...keys], deleted.map((at): [number, number] => [at, 1]));
}

const elements = () => idOf(pageOf(base).get('elements'));
const frame = list(whole(0), whole(0), whole(1), whole(1));
const LINE: Entry[] = [['frame', frame], ['pos', word('a')], ['kind', word('line')]];
const PICTURE: Entry[] = [['pos', word('a')], ['kind', word('image')], ['ph', list(textValue('body'), whole(1))]];
const TEXT: Entry[] = [['pos', word('a')], ['kind', word('text')], ['frame', frame], ['body', BODY]];
const LAYOUT: Entry[] = [['pos', word('a')], ['type', word('layout')], ['parent', word('m1')], ['elements', MAP]];

describe('a new thing is written whole and once', () => {
  const cases: [string, () => string | [number, number], Entry[], string][] = [
    ['the kind of a line', elements, LINE, 'kind'],
    ['the placeholder of a picture', elements, PICTURE, 'ph'],
    ['the type of a layout', () => 'pages', LAYOUT, 'type'],
    ['the elements of a layout', () => 'pages', LAYOUT, 'elements'],
    ['the body of a text', elements, TEXT, 'body'],
  ];

  test.each(cases)('%s is taken once and not twice', (_label, parent, entries, again) => {
    expect(takes(base, written(parent(), entries))).toBe(true);
    const second = entries.find(([key]) => key === again)!;
    expect(takes(base, written(parent(), [...entries, second]))).toBe(false);
  });

  test('one kind, not two and not one deleted at once', () => {
    const two: Entry[] = [LINE[0]!, LINE[1]!, ['kind', anyContent(textValue('line'), textValue('line'))]];
    expect(takes(base, written(elements(), two))).toBe(false);
    expect(takes(base, written(elements(), two, [3, 4]))).toBe(false);
    expect(takes(base, written(elements(), LINE, [3]))).toBe(false);
  });

  test('a position in any place, but not one deleted at once', () => {
    const last: Entry[] = [LINE[0]!, LINE[2]!, LINE[1]!];
    expect(takes(base, written(elements(), last))).toBe(true);
    expect(takes(base, written(elements(), last, [3]))).toBe(false);
  });
});

describe('a block the room holds in part is judged from where it ends', () => {
  /** Whether the room takes `second` after it has taken `first`. */
  function after(first: Uint8Array, second: Uint8Array): boolean {
    const check = slideRules.open(base, CONTEXT);
    expect(check.takes(first)).toBe(true);
    const taken = check.takes(second);
    check.destroy();
    return taken;
  }

  const run = () => idOf(runOf(base));
  const typed = (value: string) => rawUpdate(WRITER, 0, [{ parent: run(), content: { ref: 4, bytes: textValue(value).slice(1) } }]);
  /** One block of `length` collected clocks, with `[clock, length]` of the writer deleted. */
  const collected = (length: number, [at, count]: [number, number]) => Uint8Array.from([1, 1, WRITER, 0, 0, length, 1, WRITER, 1, at, count]);
  const names = (values: string[], deleted: [number, number][] = []) =>
    rawUpdate(WRITER, 0, [{ parent: idOf(elementOf(base, 'e1')), key: 'name', content: anyContent(...values.map(textValue)) }], deleted);

  test('text', () => {
    expect(after(typed('ab'), typed('abcd'))).toBe(true);
  });

  test('a collected block', () => {
    const held = collected(2, [0, 2]);
    expect(after(held, collected(4, [0, 4]))).toBe(true);
    expect(after(held, collected(4, [2, 2]))).toBe(true);
    expect(after(held, collected(4, [0, 2]))).toBe(false);
  });

  test('a list of values, whose new end must be deleted', () => {
    expect(after(names(['a']), names(['a', 'b']))).toBe(false);
    expect(after(names(['a']), names(['a', 'b'], [[1, 1]]))).toBe(true);
  });
});

test('bytes that are no update are refused', () => {
  for (const bytes of [[], [1], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]]) {
    // A room takes a check that throws for a refusal.
    let taken: boolean;
    try {
      taken = takes(base, Uint8Array.from(bytes));
    } catch {
      taken = false;
    }
    expect([bytes, taken]).toStrictEqual([bytes, false]);
  }
});

test('a new paragraph takes the attributes of the one before it', () => {
  const split = (doc: Y.Doc) => {
    lineOf(doc).setAttribute('list', 'bullet');
    const next = new Y.XmlElement('paragraph');
    next.setAttribute('list', 'bullet');
    next.insert(0, [new Y.XmlText('second')]);
    (lineOf(doc).parent as Y.XmlFragment).insert(1, [next]);
  };
  expect(change(copyOf(base, WRITER), split).length).toBeGreaterThan(2);
  expect(judged(base, split)).toBe(true);
});
