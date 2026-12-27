// The first content of a deck: the bytes, and what the deck they make holds.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import { colorMapper, resolveColor } from '../color';
import * as rule from '../keyValues';
import { createDeckReader } from '../reader';
import { buildSeed, seedUpdate } from '../seed';
import { fill, levels } from '../styleValues';
import { isId, position } from '../values';

/** The bytes the server writes into a new deck. */
const SERVER_SEED = join(import.meta.dir, '../../../../../../../../crates/achilles-slides/tests/fixtures/slide-seed.v1.bin');

const seeded = () => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, seedUpdate());
  return doc;
};
type Shared = Y.Map<unknown>;
const pagesOf = (doc: Y.Doc) => [...doc.getMap<Shared>('pages')];
const elementsOf = (page: Shared) => [...(page.get('elements') as Y.Map<Shared>)];

/** What every key of a seed page or element must be, by the same rules a reader reads with. */
const RULES: Record<string, (value: unknown) => unknown> = {
  size: rule.slideSize, type: (v) => v, kind: (v) => v, pos: position, parent: (v) => (isId(v) ? v : null),
  name: (v) => v, bg: fill, colors: rule.colorScheme, fonts: rule.fonts, ph: rule.placeholder, frame: rule.frame,
  vAlign: (v) => v, titleStyle: levels, bodyStyle: levels, otherStyle: levels, levels,
};
const SHARED = ['elements', 'notes', 'body'];

describe('the seed', () => {
  test("the bytes are the server's", () => {
    expect(Buffer.from(seedUpdate()).equals(readFileSync(SERVER_SEED))).toBe(true);
  });

  test('the bytes kept are what the function builds, all of client 1', () => {
    const built = Y.encodeStateAsUpdate(buildSeed());
    expect(Buffer.from(seedUpdate()).toString('base64')).toBe(Buffer.from(built).toString('base64'));
    const { structs, ds } = Y.decodeUpdate(seedUpdate());
    expect(new Set(structs.map((struct) => struct.id.client))).toEqual(new Set([1]));
    expect(ds.clients.size).toBe(0);
  });

  test('one master, six layouts and one title slide, with nothing left to look up', () => {
    const model = createDeckReader(seeded(), { textOrigin: null });
    expect(model.size).toEqual([12_192_000, 6_858_000]);
    expect(model.layouts().map((layout) => layout.name)).toEqual([
      'Title slide', 'Title and content', 'Section header', 'Two contents', 'Title only', 'Blank',
    ]);
    expect(model.slides()).toEqual([{ id: 's1', name: null, hidden: false, layout: 'l1' }]);
    expect(pagesOf(seeded()).map(([, page]) => page.get('type')).sort()).toEqual(['layout', 'layout', 'layout', 'layout', 'layout', 'layout', 'master', 'slide']);
    const slide = model.page('s1')!;
    expect(slide.background).toEqual({ type: 'solid', color: { hex: '#ffffff', alpha: 100_000 } });
    expect(slide.elements.map((element) => [element.placeholder, element.from, element.frame])).toEqual([
      ['centerTitle', 'slide', [1_524_000, 1_122_363, 9_144_000, 2_387_600]],
      ['subtitle', 'slide', [1_524_000, 3_602_038, 9_144_000, 1_655_762]],
    ]);
    const [title, subtitle] = slide.elements.map((element) => (element.kind === 'text' ? element.text : null)!);
    expect([title.empty, title.vAlign, title.paragraphs[0].style.align, title.paragraphs[0].base.size, title.paragraphs[0].base.font]).toEqual([true, 'bottom', 'center', 6000, 'Arial']);
    expect([subtitle.paragraphs[0].sign, subtitle.paragraphs[0].style.indent, subtitle.paragraphs[0].base.size]).toEqual([null, 0, 2400]);
    expect(model.notes('s1')).toHaveLength(1);
    // A content box takes its frame from the master.
    expect(model.page('l2')!.elements.filter((element) => element.from === 'layout').map((element) => element.frame)).toEqual([
      [838_200, 365_125, 10_515_600, 1_325_563], [838_200, 1_825_625, 10_515_600, 4_351_338],
    ]);
    expect(model.page('l6')!.elements).toEqual([]);
  });

  test('body text has a bullet on five levels, each further in', () => {
    const model = createDeckReader(seeded(), { textOrigin: null });
    const content = model.page('l2')!.elements.find((element) => element.placeholder === 'object')!;
    const rules = model.textRules({ page: 'l2', element: content.id })!;
    const found = [0, 1, 2, 3, 4].map((level) => rules.paragraph({ level }));
    expect(found.map((one) => [one.list, one.bullet])).toEqual(Array(5).fill(['bullet', '•']));
    expect(found.map((one) => one.style.indent)).toEqual([228_600, 685_800, 1_143_000, 1_600_200, 2_057_400]);
    expect(found.map((one) => one.base.size)).toEqual([2800, 2400, 2000, 1800, 1800]);
  });

  test('every id is short, every key is one of the document and every value keeps its rule', () => {
    const doc = seeded();
    expect([...doc.share.keys()].sort()).toEqual(['pages', 'settings']);
    const check = (map: Shared) => {
      for (const [key, value] of map) {
        if (!SHARED.includes(key)) expect([key, RULES[key]?.(value)]).toEqual([key, value]);
      }
    };
    check(doc.getMap('settings'));
    for (const [pageId, page] of pagesOf(doc)) {
      check(page);
      expect(pageId.length).toBeLessThanOrEqual(5);
      const type = page.get('type');
      expect(page.has('parent')).toBe(type !== 'master');
      expect(page.has('notes')).toBe(type === 'slide');
      for (const [elementId, element] of elementsOf(page)) {
        check(element);
        expect(isId(elementId) && elementId.length <= 5).toBe(true);
        expect(element.has('frame') || element.has('ph')).toBe(true);
        const body = element.get('body') as Y.XmlFragment;
        expect((body.get(0) as Y.XmlElement).nodeName).toBe('paragraph');
        expect(body.length).toBe(1);
      }
    }
  });

  test('text colours can be read on both backgrounds', () => {
    const doc = seeded();
    const colors = rule.colorScheme(doc.getMap<Shared>('pages').get('m')!.get('colors'))!;
    const luminance = (hex: string) =>
      [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
        .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
        .reduce((sum, part, at) => sum + part * [0.2126, 0.7152, 0.0722][at], 0);
    const contrast = (a: string, b: string) => {
      const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
      return (light + 0.05) / (dark + 0.05);
    };
    const muted = resolveColor({ c: 'tx1', mod: 65_000, off: 35_000 }, { colors, map: colorMapper([]) }).hex;
    for (const text of [colors.dk1, colors.dk2, colors.hlink, colors.folHlink, muted]) {
      for (const behind of [colors.lt1, colors.lt2]) expect(contrast(text, behind)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
