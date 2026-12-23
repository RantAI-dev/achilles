// R7 and R8: what stands at a crossing with more than one cell or none, and which merges count.

import { fill, one, p, set, stroke, TABLE, TEXT, type Case } from "./documents";
import * as is from "./expect";
import { SCHEME, deck, layoutPage, masterPage, own, rgb, slidePage, solid } from "./expect";

const AT = [1, 2, 3, 4];
const ACCENT1 = own(solid(rgb(SCHEME.accent1)));

const tableDeck = (over: is.Obj) =>
  deck({
    masters: [masterPage("m1")],
    layouts: [layoutPage("l1", "m1")],
    slides: [slidePage("s1", "l1", "m1", { elements: [is.table("t", own(AT), over)] })],
  });

/** The rows and columns that `TABLE` makes, without the ones named in `gone`. */
const tracks = (prefix: string, count: number, gone: string[] = []) =>
  Array.from({ length: count }, (_, at) => ({
    id: `${prefix}${at + 1}`,
    size: prefix === "r" ? at + 1 : at + 10,
  })).filter((track) => !gone.includes(track.id));

const of = (rows: number, cols: number, cells: is.Obj) => {
  const pos = (count: number) => ["A", "B", "C"].slice(0, count);
  return one({ elements: { t: TABLE(pos(rows), pos(cols), cells, { frame: AT }) } });
};
const spans = (row: number, col: number, over: is.Obj = {}) => ({
  spanTo: [`r${row}`, `c${col}`],
  body: [{}],
  ...over,
});
const merge = (row: number, col: number, rows: number, cols: number) => ({ row, col, rows, cols });

export const cases: Case[] = [
  {
    name: "R7 each key of a crossing from the lowest cell that has it, the bodies below each other",
    doc: of(2, 2, {
      "r1:c1:c": {
        inset: [1, 1, 1, 1],
        borderTop: { type: "none" },
        fill: fill("accent3"),
        body: [p(["three"])],
      },
      "r1:c1:a": { fill: fill("accent1"), body: [p(["one"])] },
      "r1:c1:b": {
        fill: fill("accent2"),
        borderTop: stroke("accent3", 5),
        borderLeft: stroke("accent2", 6),
        vAlign: "middle",
        body: [{}],
      },
      "r1:c2:a": { body: [{}] },
      "r1:c2:b": { body: [p(["two"])] },
      "r2:c2:a": { body: [{}] },
    }),
    deck: tableDeck({
      rows: tracks("r", 2),
      cols: tracks("c", 2),
      cells: [
        is.cell(0, 0, {
          fill: ACCENT1,
          borderTop: own(is.lineOf(rgb(SCHEME.accent3), 5)),
          borderLeft: own(is.lineOf(rgb(SCHEME.accent2), 6)),
          vAlign: own("middle"),
          inset: own([1, 1, 1, 1]),
          body: [is.line("one"), is.line("three")],
        }),
        is.cell(0, 1, { body: [is.para(), is.line("two")] }),
        is.cell(1, 1),
      ],
    }),
  },

  {
    name: "R8 a merge covers cells, which keep their content",
    doc: of(3, 3, {
      "r1:c1:a": spans(2, 2, { body: [p(["seen"])] }),
      "r2:c2:a": { fill: fill("accent1"), body: [p(["hidden"])] },
    }),
    deck: tableDeck({
      rows: tracks("r", 3),
      cols: tracks("c", 3),
      merges: [merge(0, 0, 2, 2)],
      cells: [
        is.cell(0, 0, { body: [is.line("seen")] }),
        is.cell(1, 1, { fill: ACCENT1, body: [is.line("hidden")] }, true),
      ],
    }),
  },

  {
    name: "R8 a deleted end moves towards the start, a deleted start takes its merge",
    doc: of(3, 3, {
      // The end row is deleted: the merge ends on the row before it.
      "r1:c1:a": spans(3, 1),
      // The end column stands before the start: no merge, deleted or not.
      "r1:c3:a": spans(1, 2),
      // The end moves back onto the start: nothing is merged.
      "r2:c3:a": spans(3, 3),
      // Cells in a deleted row and in a deleted column.
      "r3:c3:a": spans(1, 1),
      "r1:c2:a": spans(2, 3),
    }),
    then: [
      set(["s1", "elements", "t", "rows", "r3"], "deleted", true),
      set(["s1", "elements", "t", "cols", "c2"], "deleted", true),
    ],
    deck: tableDeck({
      rows: tracks("r", 3, ["r3"]),
      cols: tracks("c", 3, ["c2"]),
      merges: [merge(0, 0, 2, 1)],
      cells: [is.cell(0, 0), is.cell(0, 1), is.cell(1, 1)],
    }),
  },

  {
    name: "R8 an end that is unknown or before the start means no merge",
    doc: of(2, 2, {
      "r1:c2:a": spans(1, 1),
      "r2:c1:a": { spanTo: ["gone", "c2"], body: [{}] },
      "r2:c2:a": spans(1, 2),
    }),
    deck: tableDeck({
      rows: tracks("r", 2),
      cols: tracks("c", 2),
      cells: [is.cell(0, 1), is.cell(1, 0), is.cell(1, 1)],
    }),
  },

  {
    name: "R8 merges are taken by row then column, one over another's cell is left out",
    doc: of(3, 3, {
      "r1:c2:a": spans(2, 2),
      "r2:c1:a": spans(2, 2),
      "r2:c2:a": spans(3, 2),
      "r2:c3:a": spans(3, 3),
      "r3:c1:a": spans(3, 2),
    }),
    deck: tableDeck({
      rows: tracks("r", 3),
      cols: tracks("c", 3),
      merges: [merge(0, 1, 2, 1), merge(1, 2, 2, 1), merge(2, 0, 1, 2)],
      cells: [
        is.cell(0, 1),
        is.cell(1, 0),
        is.cell(1, 1, {}, true),
        is.cell(1, 2),
        is.cell(2, 0),
      ],
    }),
  },
];

// A header row and a table without a cell.
cases.push({
  name: "R7 no cell reads as an empty one",
  doc: one({
    elements: {
      t: TABLE(["A"], ["A"], {}, { frame: AT, headerRow: true }),
      x: TEXT({ frame: AT, pos: "W" }),
    },
  }),
  deck: deck({
    masters: [masterPage("m1")],
    layouts: [layoutPage("l1", "m1")],
    slides: [
      slidePage("s1", "l1", "m1", {
        elements: [
          is.table("t", own(AT), {
            headerRow: true,
            rows: tracks("r", 1),
            cols: tracks("c", 1),
          }),
          is.text("x", own(AT)),
        ],
      }),
    ],
  }),
});
