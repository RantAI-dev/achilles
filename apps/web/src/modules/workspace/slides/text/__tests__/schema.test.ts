// The schema and its rules against the tables "Text body" of docs/slides.md, written out here.
import { describe, expect, test } from 'bun:test';
import { cleanBodyAttrs, MARKS, PARAGRAPH_ATTRS } from '../bodyRules';
import { bodySchema } from '../schema';

const NAMES = ['bold', 'italic', 'underline', 'strike', 'size', 'font', 'color', 'link'];

const words = (name: string, ...takes: string[]) => ({ name, takes: takes as unknown[], refuses: ['other', 1, true] as unknown[] });
const whole = (name: string, min: number, max: number) => ({
  name,
  takes: [min, max] as unknown[],
  refuses: [min - 1, max + 1, min + 0.5, String(min)] as unknown[],
});
/** The attributes, each with values it takes and values it does not. */
const attributes = [
  words('align', 'left', 'center', 'right', 'justify'),
  whole('level', 0, 8),
  words('list', 'none', 'bullet', 'number'),
  { name: 'bullet', takes: ['-', 'xxxx'] as unknown[], refuses: ['', 'xxxxx', '\n', 1] as unknown[] },
  words('numbering', '1.', '1)', 'a.', 'a)', 'A.', 'A)', 'i.', 'I.'),
  whole('start', 1, 32_767),
  whole('indent', 0, 51_206_400),
  whole('hanging', 0, 51_206_400),
  whole('lineSpacing', 10_000, 1_000_000),
  whole('spaceBefore', 0, 158_400),
  whole('spaceAfter', 0, 158_400),
];

const schema = bodySchema();

describe('the schema equals the contract', () => {
  test('has its nodes and no other', () => {
    expect(Object.keys(schema.nodes).sort()).toEqual(['doc', 'hardBreak', 'paragraph', 'slideNumber', 'text']);
    expect(schema.topNodeType.spec.content).toBe('paragraph+');
    expect(schema.nodes.paragraph.spec.content).toBe('inline*');
    for (const name of ['hardBreak', 'slideNumber']) {
      expect({ attrs: Object.keys(schema.nodes[name].attrs), leaf: schema.nodes[name].isLeaf }).toEqual({ attrs: [], leaf: true });
    }
  });

  test('has the attributes of its paragraph, absent by default', () => {
    expect(Object.keys(schema.nodes.paragraph.spec.attrs!).sort()).toEqual(attributes.map(({ name }) => name).sort());
    expect(Object.values(schema.nodes.paragraph.create().attrs)).toEqual(attributes.map(() => null));
  });

  test('has its marks', () => {
    expect(Object.keys(schema.marks).sort()).toEqual([...NAMES].sort());
    expect(Object.keys(MARKS).sort()).toEqual([...NAMES].sort());
  });

  test('a mark holds the keys it was given, so the binding writes no other', () => {
    const json = (name: string, attrs?: Record<string, unknown>) => JSON.stringify(schema.mark(name, attrs).attrs);
    expect(json('link', { page: 'p1' })).toBe('{"page":"p1"}');
    expect(json('link', { href: '#a' })).toBe('{"href":"#a"}');
    expect(json('bold')).toBe('{}');
    expect(json('bold', { off: false })).toBe('{"off":false}');
    expect('page' in schema.mark('link', { href: '#a' }).attrs).toBe(false);
  });
});

describe('what the server would refuse is repaired', () => {
  test.each(attributes)('the attribute $name', ({ name, takes, refuses }) => {
    for (const value of takes) {
      const attrs = { [name]: value };
      expect(cleanBodyAttrs('paragraph', attrs)).toBe(attrs);
    }
    for (const value of refuses) expect([value, cleanBodyAttrs('paragraph', { [name]: value })![name]]).toEqual([value, null]);
    expect(Object.keys(PARAGRAPH_ATTRS)).toContain(name);
  });

  test('of a wrong value only that one goes', () => {
    expect(cleanBodyAttrs('paragraph', { align: 'middle', level: 2 })).toEqual({ align: null, level: 2 });
  });

  test.each([
    ['bold', [{}, { off: true }, { off: false }], [{ off: 1 }, { on: true }]],
    ['link', [{ href: 'https://example.com' }, { page: 'p1' }], [{}, { href: 'javascript:alert(1)' }, { page: 'a b' }, { href: '#a', page: 'p1' }]],
    ['color', [{ value: { c: 'accent1', tint: 5 } }, { value: { c: '#A0b1C2' } }], [{}, { value: 'red' }, { value: { c: 'red' } }, { value: { c: 'tx1', more: 1 } }]],
    ['size', [{ value: 100 }, { value: 400_000 }], [{ value: 99 }, { value: 400_001 }, { value: 18.5 }]],
    ['font', [{ value: '+major' }, { value: 'x'.repeat(64) }], [{ value: '' }, { value: 'x'.repeat(65) }, { value: 'a\nb' }]],
  ])('the mark %s', (name, takes, refuses) => {
    for (const attrs of takes) expect(cleanBodyAttrs(name, attrs)).toBe(attrs as never);
    for (const attrs of refuses) expect([attrs, cleanBodyAttrs(name, attrs)]).toEqual([attrs, null]);
  });
});
