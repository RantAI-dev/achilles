// What the shared cases of the two readers do not hold: a document as plain data, and what its pages
// read as. An expected object names the keys that matter; an expected list is the whole list.
import type { DocData, Value } from './docOf';

export interface Case {
  name: string;
  doc: DocData;
  pages: Record<string, Value>;
}

const solid = (c: string) => ({ type: 'solid', color: { c } });
const drawn = (hex: string) => ({ type: 'solid', color: { hex, alpha: 100_000 } });
export const colors = {
  dk1: '#111111', lt1: '#FEFEFE', dk2: '#222222', lt2: '#EEEEEE', accent1: '#0000FF', accent2: '#00FF00',
  accent3: '#FF0000', accent4: '#FFFF00', accent5: '#00FFFF', accent6: '#FF00FF', hlink: '#333333', folHlink: '#444444',
};
export const master = { type: 'master', pos: 'V', colors, fonts: { major: 'Georgia', minor: 'Verdana' } };
export const layout = { type: 'layout', pos: 'V', parent: 'm' };
export const slide = { type: 'slide', pos: 'V', parent: 'l' };
export const text = (ph: [string, number] | null, more: Record<string, Value> = {}) => ({ kind: 'text', pos: 'V', ...(ph ? { ph } : { frame: [1, 2, 3, 4] }), ...more });
export const box = (pos: string, more: Record<string, Value> = {}) => ({ kind: 'shape', geom: 'rect', pos, frame: [0, 0, 10, 10], ...more });

export const CASES: Case[] = [
  {
    name: 'a layout or master shown alone draws what is under it, with its own colour map (R3, R6)',
    doc: {
      pages: {
        m: { ...master, elements: { drawing: box('V', { fill: solid('accent1') }), held: text(['title', 0], { pos: 'W' }) } },
        l: { ...layout, colorMap: { accent1: 'accent3' }, elements: { own: box('A') } },
        k: { ...layout, pos: 'W', hideParent: true, elements: { own: box('A') } },
      },
    },
    pages: {
      l: { number: null, elements: [{ id: 'drawing', from: 'master', fill: drawn('#ff0000') }, { id: 'own', from: 'layout' }] },
      k: { elements: [{ id: 'own' }] },
      m: { number: null, elements: [{ id: 'drawing', fill: drawn('#0000ff') }, { id: 'held', from: 'master' }] },
    },
  },
  {
    name: 'a hard break alone is something (R7), a null attribute is absent, and a mark takes a theme font (R5)',
    doc: {
      pages: {
        m: master,
        l: layout,
        s: {
          ...slide,
          elements: {
            a: text(null, {
              pos: 'A',
              body: [{ attrs: { list: 'bullet', bullet: null }, content: [['a', { font: { value: '+major' } }], { el: 'hardBreak' }, 'b'] }],
            }),
            b: text(null, { pos: 'B', body: [{ content: [{ el: 'hardBreak' }] }] }),
          },
        },
      },
    },
    pages: {
      s: {
        elements: [
          { text: { empty: false, paragraphs: [{ sign: '\u2022', runs: [{ text: 'a', style: { font: 'Georgia' } }, { type: 'break' }, { text: 'b', style: { font: 'Verdana' } }] }] } },
          { text: { empty: false, paragraphs: [{ runs: [{ type: 'break' }] }] } },
        ],
      },
    },
  },
  {
    name: 'a body is empty when it is one paragraph at most with nothing in it (R7)',
    doc: {
      pages: {
        m: master,
        l: layout,
        s: {
          ...slide,
          elements: {
            a: text(null, { pos: 'A', body: [{}] }),
            b: text(null, { pos: 'B', body: [] }),
            c: text(null, { pos: 'C', body: [{}, {}] }),
            d: text(null, { pos: 'D', body: [{ content: [{ el: 'slideNumber' }] }] }),
          },
        },
      },
    },
    pages: {
      s: { elements: [{ text: { empty: true } }, { text: { empty: true } }, { text: { empty: false } }, { text: { empty: false } }] },
    },
  },
  {
    name: 'each body at one table crossing begins its lists again (R7, R10)',
    doc: {
      pages: {
        m: master,
        l: layout,
        s: {
          ...slide,
          elements: {
            x: {
              kind: 'table', pos: 'A', frame: [0, 0, 5, 5], rows: { r: { pos: 'V', size: 10 } }, cols: { c: { pos: 'V', size: 20 } },
              cells: {
                'r:c:a': { body: [{ attrs: { list: 'number' }, content: ['one'] }, { attrs: { list: 'number' }, content: ['two'] }] },
                'r:c:b': { body: [{ attrs: { list: 'number' }, content: ['three'] }] },
              },
            },
          },
        },
      },
    },
    pages: {
      s: { elements: [{ cells: [{ bodies: [{ key: 'r:c:a', paragraphs: [{ sign: '1.' }, { sign: '2.' }] }, { key: 'r:c:b', paragraphs: [{ sign: '1.' }] }] }] }] },
    },
  },
  {
    name: 'a slide takes the first master also when that one has no layout (R2)',
    doc: {
      pages: {
        m: { ...master, elements: { drawing: box('V') } },
        n: { ...master, pos: 'W' },
        l: { ...layout, parent: 'n', elements: { other: box('V') } },
        s: { type: 'slide', pos: 'V', elements: { own: box('V') } },
      },
    },
    pages: { s: { elements: [{ id: 'drawing', from: 'master' }, { id: 'own', from: 'slide' }] } },
  },
  {
    name: 'a master without readable colours or fonts reads them as absent (R6)',
    doc: {
      pages: {
        m: { ...master, colors: { ...colors, later: '#000000' }, fonts: { major: 'Georgia' } },
        l: layout,
        s: { ...slide, elements: { a: text(null, { body: [{ content: [['a', { font: { value: '+major' } }]] }] }) } },
      },
    },
    pages: { s: { elements: [{ text: { paragraphs: [{ runs: [{ style: { font: 'Arial', color: { hex: '#000000' } } }] }] } }] } },
  },
  {
    name: 'two cells at one crossing with different spans: the lowest key wins (R7)',
    doc: {
      pages: {
        m: master,
        l: layout,
        s: {
          ...slide,
          elements: {
            x: {
              kind: 'table', pos: 'A', frame: [0, 0, 5, 5], rows: { r: { pos: 'V', size: 10 }, q: { pos: 'W', size: 10 } },
              cols: { c: { pos: 'V', size: 20 }, d: { pos: 'W', size: 20 } },
              cells: { 'r:c:b': { spanTo: ['q', 'd'] }, 'r:c:a': { spanTo: ['r', 'd'] } },
            },
          },
        },
      },
    },
    pages: {
      s: {
        elements: [{ cells: [{ row: 0, col: 0, rowSpan: 1, colSpan: 2 }, { row: 1, col: 0, rowSpan: 1, colSpan: 1 }, { row: 1, col: 1, rowSpan: 1, colSpan: 1 }] }],
      },
    },
  },
  {
    name: 'slides with one position are numbered by id, and a deleted one is no page (R13)',
    doc: { pages: { m: master, l: layout, b: slide, a: slide, c: { ...slide, deleted: true } } },
    pages: { a: { number: 1 }, b: { number: 2 }, c: null },
  },
  {
    name: 'a line takes only a line name, and keeps its numbers (R1)',
    doc: { pages: { s: { ...slide, elements: { n: { kind: 'line', pos: 'V', frame: [0, 0, 1, 1], geom: 'ellipse', adjust: [5] } } } } },
    pages: { s: { elements: [{ geom: 'straight', adjust: [5] }] } },
  },
  {
    name: 'a row or column without a position or a size is left out (R1)',
    doc: {
      pages: {
        s: {
          ...slide,
          elements: {
            t: {
              kind: 'table', pos: 'V', frame: [0, 0, 1, 1], cells: {},
              rows: { r: { pos: 'V', size: 5 }, noPos: { size: 5 }, noSize: { pos: 'W' } },
              cols: { c: { pos: 'V', size: 5 }, none: { pos: 'W', size: 0 } },
            },
          },
        },
      },
    },
    pages: { s: { elements: [{ rows: [{ id: 'r', size: 5 }], cols: [{ id: 'c', size: 5 }] }] } },
  },
];
