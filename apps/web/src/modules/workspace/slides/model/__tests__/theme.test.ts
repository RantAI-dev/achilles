// Backgrounds, the theme of a master and the size of a page.
import { describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { BoxFormat } from '../actions';
import type { ColorScheme } from '../keyValues';
import { modelOf, seededDoc } from './modelOf';

const solid = (c: string) => ({ type: 'solid' as const, color: { c } });
const COLORS: ColorScheme = {
  dk1: '#111111', lt1: '#EEEEEE', dk2: '#222222', lt2: '#DDDDDD', accent1: '#AA0000', accent2: '#00AA00',
  accent3: '#0000AA', accent4: '#AAAA00', accent5: '#00AAAA', accent6: '#AA00AA', hlink: '#123456', folHlink: '#654321',
};

function started(doc = seededDoc()) {
  const made = modelOf(doc);
  const master = () => made.pages.get('m')!;
  const background = (page = 's1') => made.model.page(page)!.background;
  return { ...made, master, background };
}

describe('backgrounds', () => {
  test('a slide, a layout and the master each take one, and `null` goes back to the inherited one', () => {
    const { actions, history, pages, background } = started();
    const white = background();
    actions.setBackground(['m'], solid('#112233'));
    expect([background(), background('l1')]).toEqual([
      { type: 'solid', color: { hex: '#112233', alpha: 100_000 } },
      { type: 'solid', color: { hex: '#112233', alpha: 100_000 } },
    ]);
    actions.setBackground(['l1'], solid('accent1'));
    actions.setBackground(['s1'], { type: 'none' });
    expect([background().type, pages.get('l1')!.get('bg')]).toEqual(['none', solid('accent1')]);
    actions.setBackground(['s1', 'l1', 'm'], null);
    expect([pages.get('s1')!.has('bg'), pages.get('l1')!.has('bg'), pages.get('m')!.has('bg')]).toEqual([false, false, false]);
    expect(background()).toEqual(white);
    history.undo();
    expect(background().type).toBe('none');
  });

  test('the same one, one that is none, and pages that are not there are not written', () => {
    const { actions, history, sent, background } = started();
    actions.setBackground(['s1'], solid('accent1'));
    history.cut();
    const written = sent.length;
    actions.setBackground(['s1'], solid('accent1'));
    actions.setBackground(['l1'], null);
    actions.setBackground(['nothing'], null);
    actions.setBackground(['s1'], { type: 'solid', color: { c: 'purple' } } as unknown as BoxFormat['fill'] & object);
    expect([sent.length, background().type]).toEqual([written, 'solid']);
  });
});

describe('a picture as a background', () => {
  const picture = (n = 1) => ({ src: `/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-${String(n).padStart(12, '0')}`, width: 4, height: 3 });
  const bg = (map: Y.Map<unknown>) => map.get('bg') as { type: string; image: string; mode: string } | undefined;

  test('covers every page named, in one step, and its entry stays when that is undone', () => {
    const { doc, actions, history, pages, background } = started();
    actions.setBackgroundPicture(['s1', 'l1', 'nothing'], picture());
    const images = doc.getMap('images');
    const [[image, entry]] = [...images];
    expect([images.size, entry]).toEqual([1, [picture().src, 4, 3]]);
    expect([bg(pages.get('s1')!), bg(pages.get('l1')!), bg(pages.get('m')!)?.type]).toEqual([
      { type: 'image', image, mode: 'cover' }, { type: 'image', image, mode: 'cover' }, 'solid',
    ]);
    expect(background()).toEqual({ type: 'image', image: { id: image, src: picture().src, width: 4, height: 3 }, mode: 'cover', alpha: 100_000 });
    history.undo();
    expect([pages.get('s1')!.has('bg'), pages.get('l1')!.has('bg'), images.size, history.canUndo]).toEqual([false, false, 1, false]);
    history.redo();
    expect(bg(pages.get('l1')!)!.image).toBe(image);
  });

  test('one picture has one entry, also with a box that shows it', () => {
    const { doc, actions, pages } = started();
    actions.addImage('s1', picture(), [0, 0, 10, 10]);
    actions.setBackgroundPicture(['s1'], picture());
    expect([doc.getMap('images').size, bg(pages.get('s1')!)!.image]).toEqual([1, [...doc.getMap('images').keys()][0]]);
  });

  test('what is no picture, has no page or is so already writes nothing', () => {
    const { doc, actions, history, sent } = started();
    actions.setBackgroundPicture(['s1'], { src: 'https://example.org/a.png', width: 1, height: 1 });
    actions.setBackgroundPicture(['nothing'], picture());
    actions.setBackgroundPicture([], picture());
    expect([sent.length, doc.getMap('images').size]).toEqual([0, 0]);
    actions.setBackgroundPicture(['s1'], picture());
    history.cut();
    const written = sent.length;
    actions.setBackgroundPicture(['s1'], picture());
    expect(sent.length).toBe(written);
  });

  test('a new entry is held to the images limit, one that is there is not', () => {
    const doc = seededDoc();
    doc.transact(() => {
      for (let n = 10; n < 2009; n++) doc.getMap('images').set(`i${n}`, [picture(n).src, 4, 3]);
    });
    const { actions, sent, pages } = started(doc);
    expect(actions.setBackgroundPicture(['s1'], picture(1))).toBeUndefined();
    const written = sent.length;
    expect(actions.setBackgroundPicture(['l1'], picture(2))).toEqual({ refused: 'images' });
    expect([sent.length, pages.get('l1')!.has('bg')]).toEqual([written, false]);
    expect(actions.setBackgroundPicture(['l1'], picture(10))).toBeUndefined();
    expect(bg(pages.get('l1')!)!.image).toBe('i10');
  });
});

describe('the theme of a master', () => {
  test('a whole theme is one step, and the slides show it', () => {
    const { actions, history, master, model } = started();
    const title = () => model.page('s1')!.elements.find((found) => found.from === 'slide')!;
    const style = () => {
      const found = title() as { text: { paragraphs: { base: { color: { hex: string }; font: string } }[] } };
      return [found.text.paragraphs[0].base.color.hex, found.text.paragraphs[0].base.font];
    };
    const before = style();
    actions.setTheme('m', { name: 'Night', colors: COLORS, fonts: { major: 'Georgia', minor: 'Verdana' } });
    expect([master().get('name'), master().get('colors'), master().get('fonts')]).toEqual(['Night', COLORS, { major: 'Georgia', minor: 'Verdana' }]);
    expect(style()).toEqual(['#111111', 'Georgia']);
    history.undo();
    expect([master().has('name'), style()]).toEqual([false, before]);
    history.redo();
    expect(style()).toEqual(['#111111', 'Georgia']);
  });

  test('a name is cleaned, left as it is when left out, and `null` takes it away', () => {
    const { actions, master } = started();
    const rest = { colors: COLORS, fonts: { major: 'Arial', minor: 'Arial' } };
    actions.setTheme('m', { ...rest, name: 'Ni\u0007ght' });
    expect(master().get('name')).toBe('Night');
    actions.setTheme('m', rest);
    expect(master().get('name')).toBe('Night');
    actions.setTheme('m', { ...rest, name: null });
    expect(master().has('name')).toBe(false);
  });

  test('one colour or one font changes and the others stay', () => {
    const { actions, history, master } = started();
    const colors = master().get('colors') as ColorScheme;
    actions.setThemeColors('m', { accent1: '#ABCDEF' });
    actions.setThemeFonts('m', { minor: 'Verdana' });
    expect(master().get('colors')).toEqual({ ...colors, accent1: '#ABCDEF' });
    expect(master().get('fonts')).toEqual({ major: 'Arial', minor: 'Verdana' });
    history.undo();
    history.undo();
    expect([master().get('colors'), master().get('fonts')]).toEqual([colors, { major: 'Arial', minor: 'Arial' }]);
  });

  test('values that are none, the same values and pages that are no master are not written', () => {
    const { actions, history, sent, master } = started();
    const colors = master().get('colors') as ColorScheme;
    const fonts = { major: 'Arial', minor: 'Arial' };
    const written = sent.length;
    actions.setThemeColors('m', { accent1: 'red' });
    actions.setThemeColors('m', {});
    actions.setThemeColors('m', { accent1: colors.accent1 });
    actions.setThemeColors('l1', { accent1: '#ABCDEF' });
    actions.setThemeFonts('m', { major: '+minor' });
    actions.setThemeFonts('m', { major: 'Arial' });
    actions.setThemeFonts('s1', { major: 'Georgia' });
    actions.setTheme('m', { colors, fonts });
    actions.setTheme('m', { colors: { ...colors, extra: '#000000' } as ColorScheme, fonts });
    actions.setTheme('nothing', { colors: COLORS, fonts });
    expect([sent.length, history.canUndo]).toEqual([written, false]);
  });

  test('a theme that another client broke is replaced whole and not mended from a part', () => {
    const { doc, actions, sent, master } = started();
    doc.transact(() => master().set('colors', { dk1: '#000000' }), 'remote');
    const written = sent.length;
    actions.setThemeColors('m', { accent1: '#ABCDEF' });
    expect(sent.length).toBe(written);
    actions.setThemeColors('m', COLORS);
    expect(master().get('colors')).toEqual(COLORS);
  });
});

describe('the size of a page', () => {
  test('changes it and moves no box, in one step', () => {
    const { model, actions, history, pages } = started();
    const frames = () => model.page('s1')!.elements.map((found) => found.frame);
    const before = frames();
    actions.setSize([9_144_000, 6_858_000.4]);
    expect([model.size, model.page('s1')!.size]).toEqual([[9_144_000, 6_858_000], [9_144_000, 6_858_000]]);
    expect(frames()).toEqual(before);
    expect(pages.size).toBeGreaterThan(0);
    history.undo();
    expect(model.size).toEqual([12_192_000, 6_858_000]);
  });

  test('the same size and one out of range are not written', () => {
    const { actions, sent, history } = started();
    const written = sent.length;
    actions.setSize([12_192_000, 6_858_000]);
    actions.setSize([1, 6_858_000]);
    actions.setSize([Number.NaN, 6_858_000]);
    actions.setSize([60_000_000, 6_858_000]);
    expect([sent.length, history.canUndo]).toEqual([written, false]);
  });
});
