// Documents with a bit of everything, for the tests that change them.
import { box, layout, master, slide, text } from './cases';

const solid = (c: string) => ({ type: 'solid', color: { c } });

/** Placeholders on all three levels. */
export const PLACEHOLDERS = {
  pages: {
    m: {
      ...master,
      elements: {
        mt: text(['title', 0], { frame: [7, 7, 7, 7], inset: [1, 2, 3, 4], fill: solid('accent2') }),
        mb: box('V', { ph: ['body', 0], geom: 'roundRect', adjust: [5] }),
      },
    },
    l: {
      ...layout,
      elements: {
        lt: text(['title', 0], { frame: [100, 100, 1000, 200], rot: 60_000, fill: solid('accent1') }),
        l1: text(['body', 1], { frame: [10, 20, 30, 40] }),
        l2: text(['body', 2], { frame: [1, 1, 1, 1], deleted: true }),
      },
    },
    s: {
      ...slide,
      elements: {
        t: text(['centerTitle', 9], { pos: 'A' }),
        b: text(['body', 2], { pos: 'B' }),
        o: box('C', { ph: ['object', 1], geom: 'ellipse', frame: [9, 9, 9, 9] }),
        f: text(['footer', 0], { pos: 'D' }),
      },
    },
  },
};

/** Level styles, lists, notes and a table with three cells at one crossing. */
export const RICH = {
  pages: {
    m: {
      ...master,
      bodyStyle: [{ size: 2800, list: 'bullet' }, { size: 2400, indent: 685_800 }],
      otherStyle: [{ size: 1400 }],
      elements: { mb: text(['body', 0], { levels: [{ color: { c: 'accent3' }, italic: true }] }) },
    },
    l: { ...layout, elements: { lb: text(['body', 1], { levels: [{ size: 2000 }, { bold: true }] }) } },
    s: {
      ...slide,
      notes: [{ attrs: { list: 'number' }, content: ['say ', ['this', { bold: {} }]] }],
      elements: {
        t: text(['title', 0], { pos: 'A' }),
        b: text(['body', 1], {
          pos: 'B',
          body: [{ content: ['a', { el: 'slideNumber' }] }, { attrs: { level: 1, list: 'number', start: 3 }, content: ['c'] }],
        }),
        x: {
          kind: 'table', pos: 'C', frame: [0, 0, 5, 5],
          rows: { r: { pos: 'V', size: 10 } }, cols: { c: { pos: 'V', size: 20 }, d: { pos: 'W', size: 30 } },
          cells: {
            'r:c:a': { body: [{ content: ['one'] }] },
            'r:c:b': { body: [{}] },
            'r:c:d': { body: [{ content: ['two'] }], fill: solid('accent1') },
          },
        },
      },
    },
  },
};

/** Groups, links, pictures and a line; `bad` is an entry that names no picture yet. */
export const GROUPS = {
  settings: { size: [1_000_000, 2_000_000] },
  images: { i: ['/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', 40, 30], bad: ['https://x/y.png', 1, 1] },
  pages: {
    m: master,
    l: { ...layout, elements: { lp: { kind: 'image', ph: ['picture', 1], pos: 'V', frame: [1, 1, 1, 1], geom: 'ellipse' } } },
    s: {
      ...slide,
      bg: { type: 'image', image: 'i', mode: 'tile' },
      elements: {
        a: box('A', { group: 'g', link: { page: 's' } }),
        b: box('B', { group: 'g', link: { page: 'l' } }),
        c: box('C', { group: 'h', body: [{ content: [['x', { link: { page: 'away' } }]] }] }),
        d: box('D', { group: 'h', deleted: true }),
        n: { kind: 'line', pos: 'E', frame: [0, 0, 1, 0] },
        p: { kind: 'image', ph: ['picture', 1], pos: 'F' },
        q: { kind: 'image', pos: 'G', frame: [0, 0, 1, 1], image: 'bad' },
      },
    },
  },
};
