// What a part of a deck reads as when nothing sets it, written from R5 and R12 of docs/slides.md.
// The cases of gen.ts say only what differs. Nothing here comes out of a reader.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Obj = { [key: string]: Json };

export const own = (value: Json): Json => [value, "own"];
export const layout = (value: Json): Json => [value, "layout"];
export const master = (value: Json): Json => [value, "master"];
export const def = (value: Json): Json => [value, "default"];

export const rgb = (hex: string, alpha = 100000): Obj => ({ rgb: hex, alpha });

/** The colour scheme of every master of the cases. */
export const SCHEME = {
  dk1: "#000000",
  lt1: "#FFFFFF",
  dk2: "#1F497D",
  lt2: "#EEECE1",
  accent1: "#4F81BD",
  accent2: "#C0504D",
  accent3: "#9BBB59",
  accent4: "#8064A2",
  accent5: "#4BACC6",
  accent6: "#F79646",
  hlink: "#0000FF",
  folHlink: "#800080",
};
export const FONTS = { major: "Aptos Display", minor: "Aptos" };
export const SIZE = [12192000, 6858000];
/** The middle half of a slide of the default size. */
export const MIDDLE = [3048000, 1714500, 6096000, 3429000];
export const INSET = [91440, 45720, 91440, 45720];

export const NONE = { type: "none" };
export const solid = (color: Json): Obj => ({ type: "solid", color });
export const lineOf = (color: Json, width: number, dash = "solid"): Obj => ({
  type: "solid",
  color,
  width,
  dash,
});

// Character properties without a mark or a level style. `tx1` is `dk1` without a map.
export const CHARS: Obj = {
  size: def(1800),
  font: def("+minor"),
  color: def(rgb(SCHEME.dk1)),
  bold: def(false),
  italic: def(false),
  underline: def(false),
  strike: def(false),
};

const PARAGRAPH: Obj = {
  level: 0,
  align: def("left"),
  list: def("none"),
  bullet: def("•"),
  numbering: def("1."),
  indent: def(0),
  hanging: def(0),
  lineSpacing: def(100000),
  spaceBefore: def(0),
  spaceAfter: def(0),
};

export const run = (text: string, over: Obj = {}): Obj => ({ text, ...CHARS, ...over });
/** A slide number as it is shown (R13), without a mark. */
export const slideNumber = (shown: string): Obj => ({ slideNumber: shown, ...CHARS });
export const para = (runs: Json[] = [], over: Obj = {}): Obj => ({
  ...PARAGRAPH,
  ...CHARS,
  ...over,
  runs,
});
/** A paragraph of one run that says what the paragraph says. */
export const line = (text: string, over: Obj = {}): Obj => {
  const chars = Object.fromEntries(Object.entries(over).filter(([key]) => key in CHARS));
  return para([run(text, chars)], over);
};
export const empty = (over: Obj = {}): Json[] => [para([], over)];
/** A colour of the notes is given as stored: the rules name no map for them. */
export const NOTES: Obj = { size: def(1200), color: def({ c: "tx1" }) };
export const notes = (): Json[] => empty(NOTES);

const turned = (): Obj => ({ rot: def(0), flip: def("none") });
const worded = (): Obj => ({
  fill: def(NONE),
  stroke: def(NONE),
  inset: def(INSET),
  vAlign: def("top"),
  fit: def("none"),
  body: empty(),
});

export const text = (id: string, frame: Json, over: Obj = {}): Obj => ({
  id,
  kind: "text",
  frame,
  ...turned(),
  ...worded(),
  ...over,
});
export const shape = (id: string, frame: Json, over: Obj = {}): Obj => ({
  id,
  kind: "shape",
  frame,
  ...turned(),
  ...worded(),
  // `SHAPE` of documents.ts stores it, so it is the element's own.
  geom: own("rect"),
  adjust: def(null),
  ...over,
});
export const connector = (id: string, frame: Json, over: Obj = {}): Obj => ({
  id,
  kind: "line",
  frame,
  ...turned(),
  stroke: def(NONE),
  geom: def("straight"),
  adjust: def(null),
  ends: ["none", "none"],
  ...over,
});
export const picture = (id: string, frame: Json, over: Obj = {}): Obj => ({
  id,
  kind: "image",
  frame,
  ...turned(),
  stroke: def(NONE),
  geom: def("rect"),
  adjust: def(null),
  image: null,
  crop: [0, 0, 0, 0],
  alpha: 100000,
  ...over,
});

/** What a crossing without a cell reads as, and a cell that sets nothing. */
export const look = (over: Obj = {}): Obj => ({
  fill: def(NONE),
  borderTop: def(NONE),
  borderRight: def(NONE),
  borderBottom: def(NONE),
  borderLeft: def(NONE),
  vAlign: def("top"),
  inset: def(INSET),
  body: empty(),
  ...over,
});
export const cell = (row: number, col: number, over: Obj = {}, covered = false): Obj => ({
  row,
  col,
  covered,
  ...look(over),
});
export const table = (id: string, frame: Json, over: Obj = {}): Obj => ({
  id,
  kind: "table",
  frame,
  fill: def(NONE),
  headerRow: false,
  rows: [],
  cols: [],
  merges: [],
  cells: [],
  blank: look(),
  ...over,
});

export const white = def(solid(rgb(SCHEME.lt1)));

export const deck = (over: Obj = {}): Obj => ({
  size: SIZE,
  images: {},
  masters: [],
  layouts: [],
  slides: [],
  ...over,
});
export const masterPage = (id: string, over: Obj = {}): Obj => ({
  id,
  bg: white,
  fonts: FONTS,
  elements: [],
  ...over,
});
export const layoutPage = (id: string, parent: string, over: Obj = {}): Obj => ({
  id,
  master: parent,
  hideParent: false,
  bg: white,
  elements: [],
  ...over,
});
export const slidePage = (id: string, on: string, of: string, over: Obj = {}): Obj => ({
  id,
  layout: on,
  master: of,
  hidden: false,
  hideParent: false,
  bg: white,
  transition: { type: "none", ms: 500 },
  elements: [],
  under: [],
  notes: notes(),
  ...over,
});
