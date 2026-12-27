// What a reader makes of one value or mark that stands alone: a layout or master shown by itself,
// marks and breaks, slides at one position, and values no rule takes.

import { fill, LAYOUT, LINE, MASTER, one, p, SHAPE, SLIDE, TEXT, type Case } from "./documents";
import * as is from "./expect";
import { SCHEME, def, deck, layoutPage, masterPage, own, rgb, slidePage, solid } from "./expect";

const AT = [1, 2, 3, 4];
/** A master, its layout and a slide of one element or more, with that slide as it reads. */
const onSlide = (
  name: string,
  elements: is.Obj,
  read: is.Json[],
  skipped: number,
): Case => ({
  name,
  doc: one({ elements }),
  deck: deck({
    masters: [masterPage("m1")],
    layouts: [layoutPage("l1", "m1")],
    slides: [slidePage("s1", "l1", "m1", { elements: read })],
  }),
  skipped,
});

const accent = (at: string) => own(solid(rgb(at)));
const box = (pos: string) => SHAPE({ frame: AT, pos, fill: fill("accent1") });

const alone: Case = {
  name: "R6 a layout or master shown alone takes its own colorMap, and lists its own elements",
  doc: {
    pages: {
      m1: MASTER({
        elements: { drawing: box("V"), held: TEXT({ frame: AT, pos: "W", ph: ["title", 0] }) },
      }),
      l1: LAYOUT({ colorMap: { accent1: "accent3" }, elements: { own: box("A") } }),
      l2: LAYOUT({ pos: "W", hideParent: true, elements: { own: box("A") } }),
    },
  },
  deck: deck({
    masters: [
      masterPage("m1", {
        elements: [
          is.shape("drawing", own(AT), { fill: accent(SCHEME.accent1) }),
          is.text("held", own(AT), { ph: ["title", 0] }),
        ],
      }),
    ],
    layouts: [
      layoutPage("l1", "m1", {
        elements: [is.shape("own", own(AT), { fill: accent(SCHEME.accent3) })],
      }),
      layoutPage("l2", "m1", {
        hideParent: true,
        elements: [is.shape("own", own(AT), { fill: accent(SCHEME.accent1) })],
      }),
    ],
  }),
};

const BREAK = { element: "hardBreak" };
const broken = { break: true, ...is.CHARS };

const marks = onSlide(
  "R5 a hard break is no text, a null attribute is absent, and a mark takes a theme font",
  {
    a: TEXT({
      frame: AT,
      pos: "A",
      body: [
        p([["a", { font: { value: "+major" } }], BREAK, "b"], { list: "bullet", bullet: null }),
      ],
    }),
    b: TEXT({ frame: AT, pos: "B", body: [p([BREAK])] }),
  },
  [
    is.text("a", own(AT), {
      body: [
        is.para([is.run("a", { font: own("+major") }), broken, is.run("b")], {
          list: own("bullet"),
        }),
      ],
    }),
    is.text("b", own(AT), { body: [is.para([broken])] }),
  ],
  0,
);

const numbered = (at: string) => [
  is.para([{ ...is.slideNumber(at), ...is.NOTES }], is.NOTES),
];
const counted = (over: is.Obj = {}) => SLIDE({ notes: [p([{ element: "slideNumber" }])], ...over });

const ties: Case = {
  name: "R13 slides at one position are numbered by id, and a deleted one is no slide",
  doc: {
    pages: {
      m1: MASTER(),
      l1: LAYOUT(),
      b: counted(),
      a: counted(),
      c: counted({ deleted: true }),
    },
  },
  deck: deck({
    masters: [masterPage("m1")],
    layouts: [layoutPage("l1", "m1")],
    slides: [
      slidePage("a", "l1", "m1", { notes: numbered("1") }),
      slidePage("b", "l1", "m1", { notes: numbered("2") }),
    ],
  }),
};

const lineName = onSlide(
  "R1 a line takes only a line name, and keeps its numbers",
  { n: LINE({ frame: AT, geom: "ellipse", adjust: [5] }) },
  [is.connector("n", own(AT), { adjust: own([5]) })],
  1,
);

const tracks = onSlide(
  "R1 a row or column without a position or a size is left out",
  {
    t: {
      kind: "table",
      pos: "V",
      frame: AT,
      cells: {},
      rows: { r1: { pos: "V", size: 5 }, r2: { size: 5 }, r3: { pos: "W" } },
      cols: { c1: { pos: "V", size: 5 }, c2: { pos: "W", size: 0 } },
    },
  },
  [is.table("t", own(AT), { rows: [{ id: "r1", size: 5 }], cols: [{ id: "c1", size: 5 }] })],
  3,
);

const wholeFill = onSlide(
  "R1 a fill with a key no rule knows reads as no fill",
  { a: SHAPE({ frame: AT, fill: { ...fill("accent1"), more: 1 } }) },
  [is.shape("a", own(AT), { fill: def(is.NONE) })],
  1,
);

const wholeLevels = onSlide(
  "R1 levels with one key no rule knows read as no level styles",
  { a: TEXT({ frame: AT, levels: [{ size: 2400 }, { size: 2000, more: 1 }], body: [p(["x"])] }) },
  [is.text("a", own(AT), { body: [is.line("x")] })],
  1,
);

export const cases: Case[] = [alone, marks, ties, lineName, tracks, wholeFill, wholeLevels];
