// Short ways to write a stored document for gen.ts. A key that is not given is not stored.

import type * as Y from "../../../../apps/web/node_modules/yjs";
import { FONTS, SCHEME, type Obj } from "./expect";
import type { Piece } from "./gen";

export type Case = {
  name: string;
  doc: { settings?: Obj; images?: Obj; pages?: Obj };
  /** What happens after the pages are made, each step one transaction. */
  then?: ((pages: Y.Map<Y.Map<unknown>>) => void)[];
  deck: Obj;
  /** How many parts and values break a rule. */
  skipped?: number;
  /** The search text of the deck. */
  search?: string;
};

/** Sets `key` to `value` on a page, or on what `path` leads to from it. */
export const set =
  (path: string[], key: string, value: unknown) => (pages: Y.Map<Y.Map<unknown>>) => {
    const [first, ...rest] = path;
    let map = pages.get(first) as Y.Map<unknown>;
    for (const step of rest) map = map.get(step) as Y.Map<unknown>;
    map.set(key, value);
  };

export const MASTER = (over: Obj = {}): Obj => ({
  type: "master",
  pos: "V",
  colors: SCHEME,
  fonts: FONTS,
  elements: {},
  ...over,
});
export const LAYOUT = (over: Obj = {}): Obj => ({
  type: "layout",
  pos: "V",
  parent: "m1",
  elements: {},
  ...over,
});
export const SLIDE = (over: Obj = {}): Obj => ({
  type: "slide",
  pos: "V",
  parent: "l1",
  notes: [{}],
  elements: {},
  ...over,
});

/** A master `m1`, a layout `l1` and a slide `s1`. */
export const one = (slide: Obj = {}, layout: Obj = {}, master: Obj = {}) => ({
  pages: { m1: MASTER(master), l1: LAYOUT(layout), s1: SLIDE(slide) },
});

export const TEXT = (over: Obj = {}): Obj => ({ kind: "text", pos: "V", body: [{}], ...over });
export const SHAPE = (over: Obj = {}): Obj => ({ ...TEXT(), kind: "shape", geom: "rect", ...over });
export const LINE = (over: Obj = {}): Obj => ({ kind: "line", pos: "V", ...over });
export const IMAGE = (over: Obj = {}): Obj => ({ kind: "image", pos: "V", ...over });

/** A table of rows `r1`… and columns `c1`…, `cells` by their key. */
export const TABLE = (rows: string[], cols: string[], cells: Obj, over: Obj = {}): Obj => ({
  kind: "table",
  pos: "V",
  rows: Object.fromEntries(rows.map((pos, at) => [`r${at + 1}`, { pos, size: at + 1 }])),
  cols: Object.fromEntries(cols.map((pos, at) => [`c${at + 1}`, { pos, size: at + 10 }])),
  cells,
  ...over,
});

/** A paragraph. */
export const p = (content: Piece[], attrs: Obj = {}): Obj => ({ attrs, content }) as Obj;

export const fill = (c: string): Obj => ({ type: "solid", color: { c } });
export const stroke = (c: string, width: number): Obj => ({
  type: "solid",
  color: { c },
  width,
});
