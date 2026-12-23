// The cases the server's reader is held to as well. They say for each value where it comes from,
// which a `Page` does not carry, so their `deck` is turned into pages here and compared whole.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import colorCases from '../../../../../lib/__tests__/fixtures/slide-color-cases.json';
import docCases from '../../../../../lib/__tests__/fixtures/slide-doc-cases.json';
import numberCases from '../../../../../lib/__tests__/fixtures/slide-number-cases.json';
import positionCases from '../../../../../lib/__tests__/fixtures/slide-position-cases.json';
import { colorMapper, resolveColor } from '../color';
import type { ColorMap, ColorScheme } from '../keyValues';
import { formatNumber, numberParagraphs } from '../numbering';
import { between } from '../positions';
import { createDeckReader } from '../reader';
import type { ColorValue, Numbering } from '../styleValues';

// Any: the cases are parsed JSON that each test compares whole, so a type would only repeat the files.
type Data = any;

describe('shared colour cases', () => {
  for (const one of colorCases as Data[]) {
    test(one.name, () => {
      const map = colorMapper([one.slideMap, one.layoutMap, one.masterMap].map((found) => (found ?? null) as ColorMap | null));
      const made = resolveColor(one.color as ColorValue, { colors: one.colors as ColorScheme, map });
      expect(made).toEqual({ hex: one.rgb.toLowerCase(), alpha: one.alpha });
    });
  }
});

describe('shared number cases', () => {
  for (const one of numberCases as Data[]) {
    test(one.name, () => {
      const items = one.paragraphs.map((item: Data) => ({ ...item, start: item.start ?? 1 }));
      const signs = numberParagraphs(items).map((number, at) => (number === null ? null : formatNumber(number, items[at].numbering as Numbering)));
      expect(signs).toEqual(one.signs);
    });
  }
});

describe('shared position cases', () => {
  for (const one of positionCases as Data[]) {
    test(one.name, () => {
      expect(between(one.before, one.after, one.n, () => BigInt(one.random))).toEqual(one.positions);
    });
  }
});

/** R6 gives a theme name no colour and no font without a usable theme. A screen has to draw some. */
const DRAWN = expect.anything();
const value = (pair: Data) => pair?.[0];
const colorOf = (color: Data) => ({ hex: color.rgb.toLowerCase(), alpha: color.alpha });

/** The deck of one case, turned into what `page()` and `notes()` give. */
function expected(deck: Data, parts: Data, page: Data, type: 'slide' | 'layout' | 'master', shows: string) {
  const master = type === 'master' ? page : deck.masters.find((found: Data) => found.id === page.master);
  const family = (name: string | null) => (name === '+minor' ? master.fonts?.minor : name === '+major' ? master.fonts?.major : name) ?? DRAWN;
  const color = (found: Data) => (found ? colorOf(found) : DRAWN);
  const picture = (id: string | null) => (id === null ? null : { id, ...deck.images[id] });
  const fill = (found: Data) => {
    if (found.type === 'solid') return { ...found, color: color(found.color) };
    if (found.type === 'gradient') return { ...found, stops: found.stops.map(([place, paint]: Data) => [place, color(paint)]) };
    if (found.type === 'image') return { ...found, image: picture(found.image) };
    return found;
  };
  const stroke = (found: Data) => (found.type === 'solid' ? { ...found, color: color(found.color) } : found);
  const style = (from: Data) => ({
    size: value(from.size), font: family(value(from.font)), color: color(value(from.color)),
    bold: value(from.bold), italic: value(from.italic), underline: value(from.underline), strike: value(from.strike),
  });
  const paragraph = (from: Data) => {
    const runs: Data[] = [];
    for (const run of from.runs) {
      const look = { style: style(run), link: run.link ?? null };
      if ('slideNumber' in run) {
        // What it shows (R13) is the page's number, or `#` where the page has none.
        expect(run.slideNumber).toBe(shows);
        runs.push({ type: 'slideNumber', ...look });
        continue;
      }
      if (run.break) {
        runs.push({ type: 'break' });
        continue;
      }
      const last = runs[runs.length - 1];
      // Runs that look alike are one here.
      if (last?.type === 'text' && Bun.deepEquals([last.style, last.link], [look.style, look.link])) last.text += run.text;
      else runs.push({ type: 'text', text: run.text, ...look });
    }
    return {
      style: {
        align: value(from.align), level: from.level, indent: value(from.indent), hanging: value(from.hanging),
        lineSpacing: value(from.lineSpacing), spaceBefore: value(from.spaceBefore), spaceAfter: value(from.spaceAfter),
      },
      sign: value(from.list) === 'bullet' ? value(from.bullet) : (from.sign ?? null),
      base: style(from),
      runs,
    };
  };
  /** The case gives the paragraphs of a crossing as one list. Its stored cells say whose they are. */
  const bodies = (held: Data, at: string, paragraphs: Data[]) => {
    const keys = Object.keys(held ?? {}).filter((key) => key.startsWith(`${at}:`)).sort();
    const nothing = (body: Data[] = []) => body.length <= 1 && body.every((made) => (made.content ?? []).length === 0);
    const shown = keys.filter((key, place) => place === 0 || !nothing(held[key].body));
    if (shown.length === 0) return [{ key: null, paragraphs }];
    let from = 0;
    return shown.map((key) => ({ key, paragraphs: paragraphs.slice(from, (from += Math.max(1, held[key].body?.length ?? 0))) }));
  };
  const cells = (table: Data, held: Data) => {
    const spans = new Map(table.merges.map((merge: Data) => [`${merge.row}:${merge.col}`, merge]));
    const stored = new Map(table.cells.map((cell: Data) => [`${cell.row}:${cell.col}`, cell]));
    const covered = new Set<string>();
    for (const merge of table.merges) {
      for (let y = 0; y < merge.rows; y++) {
        for (let x = 0; x < merge.cols; x++) if (x || y) covered.add(`${merge.row + y}:${merge.col + x}`);
      }
    }
    return table.rows.flatMap((_: Data, row: number) =>
      table.cols.flatMap((__: Data, col: number) => {
        const at = `${row}:${col}`;
        if (covered.has(at)) return [];
        const cell: Data = stored.get(at) ?? table.blank;
        const span: Data = spans.get(at);
        return [{
          row, col, rowSpan: span?.rows ?? 1, colSpan: span?.cols ?? 1,
          fill: fill(value(cell.fill)), vAlign: value(cell.vAlign), inset: value(cell.inset),
          borders: {
            top: stroke(value(cell.borderTop)), right: stroke(value(cell.borderRight)),
            bottom: stroke(value(cell.borderBottom)), left: stroke(value(cell.borderLeft)),
          },
          bodies: bodies(held, `${table.rows[row].id}:${table.cols[col].id}`, cell.body.map(paragraph)),
        }];
      }),
    );
  };
  const element = (from: Page, source: string) => (found: Data) => {
    const flip = value(found.flip) ?? 'none';
    const box = {
      id: found.id, from, frame: value(found.frame), rot: value(found.rot) ?? 0,
      flipH: flip === 'h' || flip === 'hv', flipV: flip === 'v' || flip === 'hv',
      group: found.group ?? null, placeholder: found.ph?.[0] ?? null, name: found.name ?? null, alt: found.alt ?? null,
    };
    if (found.kind === 'table') {
      return { ...box, kind: 'table', fill: fill(value(found.fill)), headerRow: found.headerRow, rows: found.rows, cols: found.cols, cells: cells(found, parts.pages[source].elements[found.id].cells) };
    }
    const shaped = { geom: value(found.geom), adjust: value(found.adjust) };
    if (found.kind === 'line') return { ...box, kind: 'line', ...shaped, stroke: stroke(value(found.stroke)), ends: found.ends };
    const rest = { stroke: stroke(value(found.stroke)), link: found.link ?? null };
    if (found.kind === 'image') {
      return { ...box, kind: 'image', image: picture(found.image), ...shaped, crop: found.crop, alpha: found.alpha, ...rest };
    }
    const paragraphs = found.body.map(paragraph);
    return {
      ...box, kind: found.kind, ...(found.kind === 'text' ? { geom: 'rect', adjust: null } : shaped), fill: fill(value(found.fill)), ...rest,
      text: {
        paragraphs, empty: paragraphs.length <= 1 && paragraphs.every((made: Data) => made.runs.length === 0),
        inset: value(found.inset), vAlign: value(found.vAlign), fit: value(found.fit),
      },
    };
  };
  const from = (id: string): Page => (deck.masters.some((found: Data) => found.id === id) ? 'master' : 'layout');
  return {
    page: {
      id: page.id, type, name: page.name ?? null, size: deck.size,
      background: fill(value(page.bg)),
      hidden: page.hidden ?? false,
      transition: page.transition ?? { type: 'none', ms: 500 },
      elements: [...(page.under ?? []).map((found: Data) => element(from(found.page), found.page)(found)), ...page.elements.map(element(type, page.id))],
    },
    notes: page.notes?.map(paragraph),
  };
}

type Page = 'slide' | 'layout' | 'master';

describe('shared document cases', () => {
  for (const one of docCases as Data[]) {
    test(one.name, () => {
      const doc = new Y.Doc();
      for (const update of one.updates) Y.applyUpdate(doc, Uint8Array.from(Buffer.from(update, 'base64')));
      const reader = createDeckReader(doc, { textOrigin: {} });
      const { deck, parts } = one;
      const kept = (pages: Data[]) => pages.filter((page) => !page.deleted);
      expect([...reader.size]).toEqual(deck.size);
      expect(reader.slides()).toEqual(deck.slides.map(({ id, name = null, hidden = false, layout }: Data) => ({ id, name, hidden, layout })));
      expect(reader.layouts()).toEqual(kept(deck.layouts).map(({ id, name = null, master }: Data) => ({ id, name, master })));
      const pages = [['master', deck.masters], ['layout', deck.layouts], ['slide', deck.slides]] as const;
      for (const [type, list] of pages) {
        for (const [at, page] of kept(list as Data[]).entries()) {
          const number = type === 'slide' ? at + 1 : null;
          const want = expected(deck, parts, page, type, String(number ?? '#'));
          const made = reader.page(page.id);
          // The cases name what a layout or master has itself, not what it shows of its master.
          const elements = made?.elements.filter((element) => type === 'slide' || element.from === type);
          expect({ ...made, elements }).toEqual({ ...want.page, number } as Data);
          if (type === 'slide') expect(reader.notes(page.id)).toEqual(want.notes);
        }
      }
      reader.destroy();
    });
  }
});
