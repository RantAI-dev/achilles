// Cases both readers of a slides document must read alike: a document as plain data, and what its
// pages read as. An expected object names the keys that matter; an expected list is the whole list.
import type { DocData, Value } from './docOf';

export interface Case {
  name: string;
  doc: DocData;
  pages: Record<string, Value>;
  notes?: Record<string, Value>;
}

const solid = (c: string) => ({ type: 'solid', color: { c } });
const drawn = (hex: string) => ({ type: 'solid', color: { hex, alpha: 100_000 } });
const colors = {
  dk1: '#111111', lt1: '#FEFEFE', dk2: '#222222', lt2: '#EEEEEE', accent1: '#0000FF', accent2: '#00FF00',
  accent3: '#FF0000', accent4: '#FFFF00', accent5: '#00FFFF', accent6: '#FF00FF', hlink: '#333333', folHlink: '#444444',
};
const master = { type: 'master', pos: 'V', colors, fonts: { major: 'Georgia', minor: 'Verdana' } };
const layout = { type: 'layout', pos: 'V', parent: 'm' };
const slide = { type: 'slide', pos: 'V', parent: 'l' };
const text = (ph: [string, number] | null, more: Record<string, Value> = {}) => ({ kind: 'text', pos: 'V', ...(ph ? { ph } : { frame: [1, 2, 3, 4] }), ...more });
const box = (pos: string, more: Record<string, Value> = {}) => ({ kind: 'shape', geom: 'rect', pos, frame: [0, 0, 10, 10], ...more });

const style = { size: 1800, font: 'Verdana', color: { hex: '#111111', alpha: 100_000 }, bold: false, italic: false, underline: false, strike: false };
const paragraph = { align: 'left', level: 0, indent: 0, hanging: 0, lineSpacing: 100_000, spaceBefore: 0, spaceAfter: 0 };

export const CASES: Case[] = [
  {
    name: 'a text box with nothing said reads the last values (R5, R12)',
    doc: { pages: { m: master, l: layout, s: { ...slide, elements: { e: text(null, { body: [{ content: ['Hi'] }] }) } } } },
    pages: {
      s: {
        id: 's', type: 'slide', name: null, size: [12_192_000, 6_858_000], number: 1, background: drawn('#fefefe'),
        hidden: false, transition: { type: 'none', ms: 500 },
        elements: [{
          id: 'e', from: 'slide', frame: [1, 2, 3, 4], rot: 0, flipH: false, flipV: false, group: null, placeholder: null,
          name: null, alt: null, kind: 'text', geom: 'rect', adjust: null, fill: { type: 'none' }, stroke: { type: 'none' }, link: null,
          text: {
            paragraphs: [{ style: paragraph, sign: null, base: style, runs: [{ type: 'text', text: 'Hi', style, link: null }] }],
            empty: false, inset: [91_440, 45_720, 91_440, 45_720], vAlign: 'top', fit: 'none',
          },
        }],
      },
    },
  },
  {
    name: 'placeholders take what they lack from their counterparts (R4)',
    doc: {
      pages: {
        m: {
          ...master,
          elements: {
            mt: text(['title', 0], { frame: [7, 7, 7, 7], stroke: { type: 'none' }, inset: [1, 2, 3, 4], fill: solid('accent2') }),
            mb: box('V', { ph: ['body', 0], geom: 'roundRect', adjust: [5] }),
          },
        },
        l: {
          ...layout,
          elements: {
            lt: text(['title', 0], { frame: [100, 100, 1000, 200], rot: 60_000, flip: 'h', fill: solid('accent1'), vAlign: 'bottom', fit: 'grow' }),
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
            g: box('E', { ph: ['subtitle', 7], rot: 1 }),
          },
        },
      },
    },
    pages: {
      s: {
        elements: [
          {
            id: 't', placeholder: 'centerTitle', frame: [100, 100, 1000, 200], rot: 60_000, flipH: true, flipV: false,
            fill: drawn('#0000ff'), stroke: { type: 'none' }, text: { vAlign: 'bottom', fit: 'grow', inset: [1, 2, 3, 4] },
          },
          // The placeholder with the same index is deleted, so another of the role is taken.
          { id: 'b', frame: [10, 20, 30, 40], rot: 0 },
          { id: 'o', geom: 'ellipse', adjust: null, frame: [9, 9, 9, 9], rot: 0 },
          { id: 'f', frame: [3_048_000, 1_714_500, 6_096_000, 3_429_000] },
          { id: 'g', geom: 'rect', frame: [0, 0, 10, 10], rot: 1 },
        ],
      },
    },
  },
  {
    name: 'what goes together comes from one place, and deleted placeholders come last (R4)',
    doc: {
      pages: {
        m: {
          ...master,
          elements: {
            old: box('A', { ph: ['body', 0], frame: [5, 5, 5, 5], deleted: true }),
            new: box('B', { ph: ['body', 3], frame: [6, 6, 6, 6] }),
          },
        },
        l: {
          ...layout,
          elements: {
            turned: text(['title', 0], { frame: [1, 1, 1, 1] }),
            shaped: box('V', { ph: ['object', 1], geom: 'ellipse', frame: null }),
            bare: box('W', { ph: ['date', 0], frame: null }),
          },
        },
        s: {
          ...slide,
          elements: {
            a: text(['title', 0], { pos: 'A', rot: 90, flip: 'v' }),
            b: box('B', { ph: ['object', 1], geom: null, adjust: [7], frame: null }),
            c: box('C', { ph: ['date', 0], frame: null, rot: 9, flip: 'v', adjust: [8] }),
          },
        },
      },
    },
    pages: {
      s: {
        elements: [
          // The layout's placeholder has a frame and says nothing of turning, so nothing is turned.
          { id: 'a', frame: [1, 1, 1, 1], rot: 0, flipV: false },
          { id: 'b', geom: 'ellipse', adjust: null, frame: [6, 6, 6, 6] },
          // No frame anywhere, and only the layout has a shape.
          { id: 'c', rot: 9, flipV: true, geom: 'rect', frame: [3_048_000, 1_714_500, 6_096_000, 3_429_000] },
        ],
      },
    },
  },
  {
    name: 'a slide number counts the slides that are not deleted, hidden ones too, by pos then id (R13)',
    doc: {
      pages: {
        m: master,
        l: layout,
        b: { ...slide, pos: 'B' },
        a: { ...slide, pos: 'B', hidden: true },
        c: { ...slide, pos: 'A', deleted: true },
        d: { ...slide, pos: 'C' },
      },
    },
    pages: { a: { number: 1, hidden: true }, b: { number: 2 }, d: { number: 3 }, c: null, l: { number: null }, m: { number: null } },
  },
  {
    name: 'drawing order, hidden parents and a slide whose layout is gone (R2, R3)',
    doc: {
      pages: {
        m: { ...master, elements: { ma: box('B'), mb: box('A'), mt: text(['title', 0]) } },
        l: { ...layout, pos: 'B', bg: solid('accent3'), elements: { la: box('Z'), lt: text(['title', 0], { pos: 'a' }) } },
        k: { ...layout, pos: 'C', hideParent: true, elements: { ka: box('A'), kt: text(['title', 0]) } },
        s1: { ...slide, pos: 'A', elements: { sb: box('A'), sa: box('A'), sd: box('A', { deleted: true }) } },
        s2: { ...slide, pos: 'B', parent: 'gone', hidden: true, hideParent: true, elements: { sc: box('A') } },
        s3: { ...slide, pos: 'C', parent: 'k', transition: { type: 'push' }, elements: {} },
        s4: { ...slide, pos: 'D', deleted: true },
      },
    },
    pages: {
      s1: { number: 1, elements: [{ id: 'mb', from: 'master' }, { id: 'ma' }, { id: 'la', from: 'layout' }, { id: 'sa', from: 'slide' }, { id: 'sb' }] },
      s2: { number: 2, hidden: true, background: drawn('#ff0000'), elements: [{ id: 'sc' }] },
      s3: { number: 3, transition: { type: 'push', ms: 500 }, background: drawn('#fefefe'), elements: [{ id: 'ka' }] },
      k: { type: 'layout', number: null, elements: [{ id: 'ka', from: 'layout' }, { id: 'kt' }] },
      l: { elements: [{ id: 'mb' }, { id: 'ma' }, { id: 'la' }, { id: 'lt' }] },
      m: { elements: [{ id: 'mb' }, { id: 'ma' }, { id: 'mt', from: 'master' }] },
      s4: null,
    },
  },
  {
    name: 'text properties come from the nearest place that says them (R5, R10)',
    doc: {
      pages: {
        m: {
          ...master,
          titleStyle: [{ size: 4400, font: '+major', align: 'center' }],
          bodyStyle: [{ size: 2800, list: 'bullet', indent: 228_600, hanging: 228_600, spaceBefore: 1000 }, { size: 2400, indent: 685_800 }],
          otherStyle: [{ size: 1400 }],
          elements: { mb: text(['body', 0], { levels: [{ color: { c: 'accent3' }, size: 900, italic: true }] }) },
        },
        l: { ...layout, elements: { lb: text(['body', 1], { levels: [{ size: 2000 }, { bold: true }] }) } },
        s: {
          ...slide,
          notes: [{ attrs: { list: 'number' }, content: ['say ', ['this', { bold: {} }]] }],
          elements: {
            t: text(['title', 0], { pos: 'A', body: [{}] }),
            b: text(['body', 1], {
              pos: 'B',
              levels: [{ underline: true }],
              body: [
                { content: ['a', ['b', { italic: { off: true }, size: { value: 100 }, font: { value: '+major' } }], { el: 'hardBreak' }, { el: 'slideNumber' }] },
                { attrs: { level: 1, list: 'number', start: 3 }, content: ['c'] },
                { attrs: { level: 1, list: 'number', start: 3, bullet: null }, content: ['d'] },
                { attrs: { level: 1, list: 'bullet', bullet: '-' }, content: [['e', { bold: { off: true }, color: { value: { c: '#ABCDEF' } } }]] },
                { attrs: { level: 7, list: 'none', align: 'right' } },
              ],
            }),
            x: {
              kind: 'table', pos: 'C', ph: ['object', 3], frame: [0, 0, 5, 5], headerRow: true,
              rows: { r: { pos: 'V', size: 10 } }, cols: { c: { pos: 'V', size: 20 }, d: { pos: 'W', size: 30 } },
              cells: {
                'r:c:a': { body: [{ content: ['one'] }], borderTop: { type: 'none' } },
                'r:c:b': { body: [{}] },
                'r:c:d': { body: [{ content: ['two'] }], fill: solid('accent1') },
              },
            },
          },
        },
      },
    },
    pages: {
      s: {
        elements: [
          { id: 't', text: { empty: true, paragraphs: [{ style: { align: 'center' }, sign: null, base: { size: 4400, font: 'Georgia' }, runs: [] }] } },
          {
            id: 'b',
            text: {
              paragraphs: [
                {
                  style: { level: 0, indent: 228_600, hanging: 228_600, spaceBefore: 1000 },
                  sign: '•',
                  base: { size: 2000, color: { hex: '#ff0000' }, italic: true, underline: true, bold: false },
                  runs: [
                    { type: 'text', text: 'a', style: { italic: true, size: 2000 } },
                    { type: 'text', text: 'b', style: { italic: false, size: 100, font: 'Georgia' } },
                    { type: 'break' },
                    { type: 'slideNumber', style: { size: 2000 } },
                  ],
                },
                // A list of one level stands for the deeper levels too: the element's underline, the master
                // placeholder's size. The layout's second level says bold.
                { style: { level: 1, indent: 685_800 }, sign: '3.', base: { bold: true, underline: true, italic: true, size: 900, color: { hex: '#ff0000' } } },
                { sign: '4.' },
                { sign: '-', runs: [{ style: { bold: false, color: { hex: '#abcdef' } } }] },
                { style: { level: 7, align: 'right' }, sign: null, base: { size: 900, bold: true }, runs: [] },
              ],
            },
          },
          {
            id: 'x', kind: 'table', placeholder: 'object', headerRow: true, rot: 0, flipH: false, fill: { type: 'none' },
            rows: [{ id: 'r', size: 10 }], cols: [{ id: 'c', size: 20 }, { id: 'd', size: 30 }],
            cells: [
              {
                row: 0, col: 0, rowSpan: 1, colSpan: 1, fill: drawn('#0000ff'), vAlign: 'top', inset: [91_440, 45_720, 91_440, 45_720],
                borders: { top: { type: 'none' }, left: { type: 'none' } },
                bodies: [{ key: 'r:c:a', paragraphs: [{ base: { size: 1400 } }] }, { key: 'r:c:d' }],
              },
              { row: 0, col: 1, fill: { type: 'none' }, bodies: [{ key: null, paragraphs: [{ sign: null, base: { size: 1400 }, runs: [] }] }] },
            ],
          },
        ],
      },
    },
    notes: { s: [{ sign: '1.', base: { size: 1200, font: 'Verdana' }, runs: [{ text: 'say ' }, { text: 'this', style: { bold: true, size: 1200 } }] }] },
  },
  {
    name: 'one colour map for everything a slide shows (R6)',
    doc: {
      pages: {
        m: { ...master, bg: solid('bg1'), colorMap: { bg1: 'lt2', accent1: 'accent4' }, elements: { e: box('V', { fill: solid('accent1') }) } },
        l: layout,
        k: { ...layout, pos: 'W', colorMap: { accent1: 'accent3' } },
        s1: { ...slide, pos: 'A', colorMap: { accent1: 'accent2', bg1: 'dk2' } },
        s2: { ...slide, pos: 'B', parent: 'k' },
      },
    },
    pages: {
      s1: { background: drawn('#222222'), elements: [{ fill: drawn('#00ff00') }] },
      s2: { background: drawn('#eeeeee'), elements: [{ fill: drawn('#ff0000') }] },
      k: { elements: [{ fill: drawn('#ff0000') }] },
      l: { elements: [{ fill: drawn('#ffff00') }] },
      m: { elements: [{ fill: drawn('#ffff00') }] },
    },
  },
  {
    name: 'groups, pictures, links and lines (R9, R11, R12)',
    doc: {
      settings: { size: [1_000_000, 2_000_000] },
      images: { i: ['/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', 40, 30], bad: ['https://x/y.png', 1, 1] },
      pages: {
        m: master,
        l: { ...layout, elements: { lp: { kind: 'image', ph: ['picture', 1], pos: 'V', frame: [1, 1, 1, 1], geom: 'ellipse' } } },
        s: {
          ...slide,
          bg: { type: 'image', image: 'i', mode: 'tile' },
          elements: {
            a: box('A', { group: 'g', link: { page: 's' }, geom: 'no-such-shape', adjust: [1] }),
            b: box('B', { group: 'g', link: { page: 'l' } }),
            c: box('C', { group: 'h', link: { href: 'https://example.com' }, body: [{ content: [['x', { link: { page: 'away' } }]] }] }),
            d: box('D', { group: 'h', deleted: true }),
            n: { kind: 'line', pos: 'E', frame: [0, 0, 1, 0], stroke: { type: 'solid', color: { c: 'tx1', alpha: 50_000 }, width: 0 } },
            p: { kind: 'image', ph: ['picture', 1], pos: 'F' },
            q: { kind: 'image', pos: 'G', frame: [0, 0, 1, 1], image: 'bad', crop: [-5, 0, 0, 0], alpha: 7 },
            r: { kind: 'chart', pos: 'H', frame: [0, 0, 1, 1] },
          },
        },
      },
    },
    pages: {
      s: {
        size: [1_000_000, 2_000_000],
        background: { type: 'image', image: { id: 'i', width: 40, height: 30 }, mode: 'tile', alpha: 100_000 },
        elements: [
          { id: 'a', group: 'g', link: { page: 's' }, geom: 'no-such-shape', adjust: [1] },
          { id: 'b', group: 'g', link: null },
          { id: 'c', group: null, link: { href: 'https://example.com' }, text: { paragraphs: [{ runs: [{ text: 'x', link: null }] }] } },
          {
            id: 'n', kind: 'line', geom: 'straight', ends: ['none', 'none'],
            stroke: { type: 'solid', color: { hex: '#111111', alpha: 50_000 }, width: 0, dash: 'solid' },
          },
          { id: 'p', image: null, geom: 'ellipse', frame: [1, 1, 1, 1], crop: [0, 0, 0, 0], alpha: 100_000 },
          { id: 'q', image: null, geom: 'rect', crop: [-5, 0, 0, 0], alpha: 7 },
        ],
      },
    },
  },
];
