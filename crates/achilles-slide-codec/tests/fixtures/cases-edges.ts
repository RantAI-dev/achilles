// R2, R6 and R7 at their edges, and the search text of a deck.

import {
  fill,
  LAYOUT,
  LINE,
  MASTER,
  one,
  p,
  SHAPE,
  SLIDE,
  TABLE,
  TEXT,
  type Case,
} from "./documents";
import * as is from "./expect";
import {
  SCHEME,
  def,
  deck,
  layoutPage,
  masterPage,
  own,
  rgb,
  slidePage,
  solid,
} from "./expect";

const AT = [1, 2, 3, 4];
const BLACK = def(rgb(SCHEME.dk1));
const onAccent3 = def(solid(rgb(SCHEME.accent3)));

const firstMaster: Case = {
  name: "R2 a slide takes the first master alone when that has no layout",
  doc: {
    pages: {
      m1: MASTER({ pos: "A" }),
      m2: MASTER({ pos: "B" }),
      l1: LAYOUT({ parent: "m2" }),
      s1: { type: "slide", pos: "A", notes: [{}], elements: {} },
      s2: SLIDE({ pos: "B" }),
    },
  },
  deck: deck({
    masters: [masterPage("m1"), masterPage("m2")],
    layouts: [layoutPage("l1", "m2")],
    slides: [slidePage("s1", "", "m1", { layout: null }), slidePage("s2", "l1", "m2")],
  }),
};

const inColor = (c: string) => ({ color: { value: { c } } });

const notesColors: Case = {
  name: "R6 notes take no colorMap, but the standard map and the master's colors",
  doc: {
    pages: {
      m1: MASTER({ colorMap: { tx1: "dk2" } }),
      l1: LAYOUT({ colorMap: { tx1: "accent1", bg1: "accent3" } }),
      s1: SLIDE({
        colorMap: { tx1: "accent2" },
        notes: [p(["a", ["b", inColor("bg1")], ["c", inColor("accent2")]])],
      }),
    },
  },
  deck: deck({
    masters: [masterPage("m1")],
    layouts: [layoutPage("l1", "m1", { bg: onAccent3 })],
    slides: [
      slidePage("s1", "l1", "m1", {
        bg: onAccent3,
        notes: [
          is.para(
            [
              is.run("a", is.NOTES),
              is.run("b", { ...is.NOTES, color: own(rgb(SCHEME.lt1)) }),
              is.run("c", { ...is.NOTES, color: own(rgb(SCHEME.accent2)) }),
            ],
            is.NOTES,
          ),
        ],
      }),
    ],
  }),
};

const NONE_OF_IT = { bg: def(solid(null)) };
const UNCOLOURED = { color: def(null) };

const noTheme: Case = {
  name: "R6 a master without usable colors or fonts gives a theme name no colour and no font",
  doc: one(
    {
      elements: {
        a: SHAPE({ frame: AT, pos: "A", fill: fill("accent1"), body: [p(["x"])] }),
        b: SHAPE({ frame: AT, pos: "B", fill: fill("#112233") }),
      },
    },
    {},
    { colors: { dk1: "#000000" }, fonts: { major: "Aptos" } },
  ),
  deck: deck({
    masters: [masterPage("m1", { ...NONE_OF_IT, fonts: null })],
    layouts: [layoutPage("l1", "m1", NONE_OF_IT)],
    slides: [
      slidePage("s1", "l1", "m1", {
        ...NONE_OF_IT,
        elements: [
          is.shape("a", own(AT), {
            fill: own(solid(null)),
            body: [is.line("x", UNCOLOURED)],
          }),
          is.shape("b", own(AT), {
            fill: own(solid(rgb("#112233"))),
            body: is.empty(UNCOLOURED),
          }),
        ],
        notes: is.empty({ ...is.NOTES, ...UNCOLOURED }),
      }),
    ],
  }),
  skipped: 2,
};

const numbered = (text: string) => p([text], { list: "number" });
const signed = (text: string, sign: string) => is.line(text, { list: own("number"), sign });

const crossing: Case = {
  name: "R7 each body of a crossing stays one of its own, so its lists begin again",
  doc: one({
    elements: {
      t: TABLE(
        ["A"],
        ["A"],
        {
          "r1:c1:a": { body: [numbered("one"), numbered("two")] },
          "r1:c1:b": { body: [{}] },
          "r1:c1:c": { body: [{}, {}] },
          "r1:c1:d": { body: [numbered("three")] },
          "r1:c1:e": { body: [p([{ element: "hardBreak" }])] },
          "r1:c1:f": { body: [p([{ element: "slideNumber" }])] },
        },
        { frame: AT },
      ),
    },
  }),
  deck: deck({
    masters: [masterPage("m1")],
    layouts: [layoutPage("l1", "m1")],
    slides: [
      slidePage("s1", "l1", "m1", {
        elements: [
          is.table("t", own(AT), {
            rows: [{ id: "r1", size: 1 }],
            cols: [{ id: "c1", size: 10 }],
            cells: [
              is.cell(0, 0, {
                body: [
                  signed("one", "1."),
                  signed("two", "2."),
                  is.para(),
                  is.para(),
                  signed("three", "1."),
                  is.para([{ break: true, ...is.CHARS }]),
                  is.para([is.slideNumber("1")]),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  }),
};

const words = (text: string, over: is.Obj = {}) => TEXT({ frame: AT, body: [p([text])], ...over });
const said = (id: string, text: string, over: is.Obj = {}) =>
  is.text(id, own(AT), { body: [is.line(text)], ...over });
const noted = (...lines: string[]) => lines.map((text) => is.line(text, is.NOTES));
const under = [
  { ...said("mt", "Master words"), page: "m1" },
  { ...said("lt", "Layout words"), page: "l1" },
];
const inCell = (text: string) => ({ body: [p([text])] });

const search: Case = {
  name: "the search text: titles first, cells by row, notes last, what is shown only",
  doc: {
    pages: {
      m1: MASTER({ elements: { mt: words("Master words") } }),
      l1: LAYOUT({ elements: { lt: words("Layout words") } }),
      a: SLIDE({
        pos: "A",
        notes: [p(["First notes"]), p(["more notes"])],
        elements: {
          b: TEXT({
            frame: AT,
            pos: "A",
            body: [
              p(["Body ", { element: "slideNumber" }]),
              p(["one", { element: "hardBreak" }, "two"]),
              {},
            ],
          }),
          d: words("Deleted box", { pos: "B", deleted: true }),
          l: LINE({ frame: AT, pos: "B" }),
          // Rows and columns stand the other way round than their ids, and the first cell covers
          // the one beside it.
          t: TABLE(
            ["B", "A"],
            ["B", "A"],
            {
              "r1:c1:a": inCell("r1c1"),
              "r1:c2:a": inCell("r1c2"),
              "r2:c1:a": inCell("covered"),
              "r2:c2:a": { ...inCell("r2c2"), spanTo: ["r2", "c1"] },
            },
            { frame: AT, pos: "C" },
          ),
          title: words("Title", { pos: "D", ph: ["title", 0] }),
        },
      }),
      b: SLIDE({
        pos: "B",
        hidden: true,
        notes: [p(["Second notes"])],
        elements: { h: words("Hidden slide") },
      }),
      c: SLIDE({ pos: "C", deleted: true, elements: { x: words("Deleted slide") } }),
    },
  },
  deck: deck({
    masters: [masterPage("m1", { elements: [said("mt", "Master words")] })],
    layouts: [layoutPage("l1", "m1", { elements: [said("lt", "Layout words")] })],
    slides: [
      slidePage("a", "l1", "m1", {
        under,
        notes: noted("First notes", "more notes"),
        elements: [
          is.text("b", own(AT), {
            body: [
              is.para([is.run("Body "), is.slideNumber("1")]),
              is.para([is.run("one"), { break: true, ...is.CHARS }, is.run("two")]),
              is.para(),
            ],
          }),
          is.connector("l", own(AT)),
          is.table("t", own(AT), {
            rows: [
              { id: "r2", size: 2 },
              { id: "r1", size: 1 },
            ],
            cols: [
              { id: "c2", size: 11 },
              { id: "c1", size: 10 },
            ],
            merges: [{ row: 0, col: 0, rows: 1, cols: 2 }],
            cells: [
              is.cell(0, 0, { body: [is.line("r2c2")] }),
              is.cell(0, 1, { body: [is.line("covered")] }, true),
              is.cell(1, 0, { body: [is.line("r1c2")] }),
              is.cell(1, 1, { body: [is.line("r1c1")] }),
            ],
          }),
          said("title", "Title", { ph: ["title", 0] }),
        ],
      }),
      slidePage("b", "l1", "m1", {
        hidden: true,
        under,
        notes: noted("Second notes"),
        elements: [said("h", "Hidden slide")],
      }),
    ],
  }),
  search:
    "Title\nBody \none\ntwo\nr2c2\nr1c2\nr1c1\nFirst notes\nmore notes\nHidden slide\nSecond notes",
};

export const cases: Case[] = [firstMaster, notesColors, noTheme, crossing, search];
