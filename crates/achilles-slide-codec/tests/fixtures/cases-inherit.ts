// R4, R5, R6, R10 and R11: what an element and its text take from elsewhere, colours, numbers and
// crops.

import { fill, IMAGE, LAYOUT, MASTER, one, p, SHAPE, SLIDE, stroke, TABLE, TEXT, type Case } from "./documents";
import * as is from "./expect";
import {
  MIDDLE,
  SCHEME,
  def,
  deck,
  layout,
  layoutPage,
  master,
  masterPage,
  own,
  rgb,
  slidePage,
  solid,
} from "./expect";

const at = (n: number) => [n, n, n, n];
const PICTURE = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";

const baseDeck = (slide = {}, layoutOver = {}, masterOver = {}, images = {}) =>
  deck({
    images,
    masters: [masterPage("m1", masterOver)],
    layouts: [layoutPage("l1", "m1", layoutOver)],
    slides: [slidePage("s1", "l1", "m1", slide)],
  });

/** A placeholder of a text element, which stores a frame only when `over` gives one. */
const PH = (role: string, index: number, over = {}) => TEXT({ ph: [role, index], ...over });
const ph = (role: string, index: number, over = {}) => ({ ph: [role, index], ...over });

const counterparts: Case[] = [
  {
    name: "R4 the counterpart on the layout: index and family, then role, then family",
    doc: one(
      {
        elements: {
          x1: PH("subtitle", 3, { pos: "A" }),
          x2: PH("subtitle", 9, { pos: "B" }),
          x3: PH("centerTitle", 5, { pos: "C" }),
          x4: PH("picture", 1, { pos: "D" }),
        },
      },
      {
        elements: {
          a: PH("body", 1, { pos: "A", frame: at(10) }),
          b: PH("subtitle", 2, { pos: "B", frame: at(20) }),
          c: PH("object", 3, { pos: "C", frame: at(30) }),
          d: PH("title", 0, { pos: "D", frame: at(40) }),
        },
      },
    ),
    deck: baseDeck(
      {
        elements: [
          is.text("x1", layout(at(30)), ph("subtitle", 3)),
          is.text("x2", layout(at(20)), ph("subtitle", 9)),
          is.text("x3", layout(at(40)), ph("centerTitle", 5)),
          is.text("x4", def(is.MIDDLE), ph("picture", 1)),
        ],
      },
      {
        elements: [
          is.text("a", own(at(10)), ph("body", 1)),
          is.text("b", own(at(20)), ph("subtitle", 2)),
          is.text("c", own(at(30)), ph("object", 3)),
          is.text("d", own(at(40)), ph("title", 0)),
        ],
      },
    ),
  },

  {
    name: "R4 the counterpart on the master is the first of the family",
    doc: one(
      {
        elements: {
          st: PH("title", 0, { pos: "A" }),
          sb: PH("body", 1, { pos: "B" }),
          sd: PH("object", 4, { pos: "C" }),
          sf: PH("footer", 11, { pos: "D" }),
        },
      },
      { elements: { lt: PH("centerTitle", 0, { pos: "A" }), lb: PH("body", 1, { pos: "B" }) } },
      {
        elements: {
          mt: PH("title", 0, { pos: "A", frame: at(1) }),
          mb1: PH("object", 7, { pos: "B", frame: at(2) }),
          mb2: PH("body", 1, { pos: "C", frame: at(3) }),
          mf: PH("footer", 12, { pos: "D", frame: at(4) }),
        },
      },
    ),
    deck: baseDeck(
      {
        elements: [
          is.text("st", master(at(1)), ph("title", 0)),
          is.text("sb", master(at(2)), ph("body", 1)),
          is.text("sd", master(at(2)), ph("object", 4)),
          // No footer on the layout: the family is its own.
          is.text("sf", master(at(4)), ph("footer", 11)),
        ],
      },
      {
        elements: [
          is.text("lt", master(at(1)), ph("centerTitle", 0)),
          is.text("lb", master(at(2)), ph("body", 1)),
        ],
      },
      {
        elements: [
          is.text("mt", own(at(1)), ph("title", 0)),
          is.text("mb1", own(at(2)), ph("object", 7)),
          is.text("mb2", own(at(3)), ph("body", 1)),
          is.text("mf", own(at(4)), ph("footer", 12)),
        ],
      },
    ),
  },

  {
    name: "R4 a deleted placeholder counts only when no other fits",
    doc: one(
      {
        elements: {
          s1: PH("body", 1, { pos: "A" }),
          s2: PH("picture", 2, { pos: "B" }),
          s3: PH("date", 1, { pos: "C" }),
        },
      },
      {
        elements: {
          gone: PH("body", 1, { pos: "A", frame: at(1), deleted: true }),
          live: PH("object", 5, { pos: "B", frame: at(2) }),
          pic: PH("picture", 2, { pos: "C", frame: at(3), deleted: true }),
        },
      },
      { elements: { when: PH("date", 9, { frame: at(4), deleted: true }) } },
    ),
    deck: baseDeck(
      {
        elements: [
          is.text("s1", layout(at(2)), ph("body", 1)),
          is.text("s2", layout(at(3)), ph("picture", 2)),
          is.text("s3", master(at(4)), ph("date", 1)),
        ],
      },
      { elements: [is.text("live", own(at(2)), ph("object", 5))] },
    ),
  },

  (() => {
    const chars = { color: def(rgb(SCHEME.dk1)) };
    const mine = {
      rot: own(60000),
      flip: own("h"),
      geom: own("ellipse"),
      adjust: own([1]),
      fill: own(solid(rgb(SCHEME.accent1))),
      stroke: own(is.lineOf(rgb(SCHEME.accent2), 12700)),
      inset: own([1, 2, 3, 4]),
      vAlign: own("bottom"),
      fit: own("grow"),
      body: is.empty(chars),
    };
    const theirs = Object.fromEntries(
      Object.entries(mine).map(([key, value]) =>
        key === "body" ? [key, value] : [key, master((value as unknown[])[0] as is.Json)],
      ),
    );
    const onLayout = {
      ...theirs,
      fill: own(solid(rgb(SCHEME.accent2))),
      vAlign: own("middle"),
    };
    const onSlide = {
      ...theirs,
      fill: layout(solid(rgb(SCHEME.accent2))),
      vAlign: layout("middle"),
    };
    return {
      name: "R4 the keys an element lacks come from the layout, else from the master",
      doc: one(
        { elements: { sp: SHAPE({ ph: ["body", 1], geom: undefined }) } },
        {
          elements: {
            lp: SHAPE({ ph: ["body", 1], geom: undefined, fill: fill("accent2"), vAlign: "middle" }),
          },
        },
        {
          elements: {
            mp: SHAPE({
              ph: ["body", 1],
              frame: at(5),
              rot: 60000,
              flip: "h",
              geom: "ellipse",
              adjust: [1],
              fill: fill("accent1"),
              stroke: stroke("accent2", 12700),
              inset: [1, 2, 3, 4],
              vAlign: "bottom",
              fit: "grow",
            }),
          },
        },
      ),
      deck: baseDeck(
        { elements: [is.shape("sp", master(at(5)), { ...ph("body", 1), ...onSlide })] },
        { elements: [is.shape("lp", master(at(5)), { ...ph("body", 1), ...onLayout })] },
        { elements: [is.shape("mp", own(at(5)), { ...ph("body", 1), ...mine })] },
      ),
    };
  })(),

  {
    name: "R4 frame, rot and flip come from one element, and geom and adjust from one",
    doc: one(
      {
        elements: {
          a: SHAPE({ ph: ["body", 1], pos: "A", frame: at(7), geom: undefined }),
          b: SHAPE({ ph: ["body", 1], pos: "B", geom: "diamond" }),
          c: SHAPE({ ph: ["body", 1], pos: "C", rot: 120000, geom: undefined }),
          d: SHAPE({ ph: ["footer", 3], pos: "D", rot: 120000, adjust: [3], geom: undefined }),
        },
      },
      {
        elements: {
          lp: SHAPE({
            ph: ["body", 1],
            frame: at(5),
            rot: 60000,
            flip: "v",
            geom: "ellipse",
            adjust: [2],
          }),
        },
      },
    ),
    deck: baseDeck(
      {
        elements: [
          is.shape("a", own(at(7)), {
            ...ph("body", 1),
            geom: layout("ellipse"),
            adjust: layout([2]),
          }),
          is.shape("b", layout(at(5)), {
            ...ph("body", 1),
            rot: layout(60000),
            flip: layout("v"),
            geom: own("diamond"),
          }),
          is.shape("c", layout(at(5)), {
            ...ph("body", 1),
            rot: layout(60000),
            flip: layout("v"),
            geom: layout("ellipse"),
            adjust: layout([2]),
          }),
          // No counterpart has a frame or a geom, so its own rot and adjust hold.
          is.shape("d", def(MIDDLE), {
            ...ph("footer", 3),
            rot: own(120000),
            geom: def("rect"),
            adjust: own([3]),
          }),
        ],
      },
      {
        elements: [
          is.shape("lp", own(at(5)), {
            ...ph("body", 1),
            rot: own(60000),
            flip: own("v"),
            geom: own("ellipse"),
            adjust: own([2]),
          }),
        ],
      },
    ),
  },

  {
    name: "R4 what the layout's frame and geom leave out is absent, not taken from the master",
    doc: one(
      {
        elements: {
          sp: SHAPE({ ph: ["body", 1], pos: "A", geom: undefined }),
          // Its own rot, flip and adjust do not hold either: a frame and a geom are inherited.
          sq: SHAPE({
            ph: ["body", 1],
            pos: "B",
            geom: undefined,
            rot: 120000,
            flip: "h",
            adjust: [3],
          }),
        },
      },
      { elements: { lp: SHAPE({ ph: ["body", 1], frame: at(5), geom: "diamond" }) } },
      {
        elements: {
          mp: SHAPE({
            ph: ["body", 1],
            frame: at(6),
            rot: 60000,
            flip: "v",
            geom: "ellipse",
            adjust: [1],
          }),
        },
      },
    ),
    deck: baseDeck(
      {
        elements: ["sp", "sq"].map((id) =>
          is.shape(id, layout(at(5)), { ...ph("body", 1), geom: layout("diamond") }),
        ),
      },
      { elements: [is.shape("lp", own(at(5)), { ...ph("body", 1), geom: own("diamond") })] },
      {
        elements: [
          is.shape("mp", own(at(6)), {
            ...ph("body", 1),
            rot: own(60000),
            flip: own("v"),
            geom: own("ellipse"),
            adjust: own([1]),
          }),
        ],
      },
    ),
  },

  (() => {
    const full = {
      geom: "ellipse",
      fill: fill("accent1"),
      stroke: stroke("accent2", 100),
      inset: at(9),
      vAlign: "middle",
    };
    const read = {
      geom: own("ellipse"),
      fill: own(solid(rgb(SCHEME.accent1))),
      stroke: own(is.lineOf(rgb(SCHEME.accent2), 100)),
      inset: own(at(9)),
      vAlign: own("middle"),
    };
    return {
      name: "R4 a key is taken only by a kind that has it",
      doc: one(
        {
          elements: {
            si: IMAGE({ ph: ["picture", 1], pos: "A" }),
            st: { ...TABLE([], [], {}), ph: ["object", 2], pos: "B" },
          },
        },
        {
          elements: {
            lpic: SHAPE({ ph: ["picture", 1], pos: "A", frame: at(5), ...full }),
            lo: SHAPE({ ph: ["object", 2], pos: "B", frame: at(6), ...full }),
          },
        },
      ),
      deck: baseDeck(
        {
          elements: [
            is.picture("si", layout(at(5)), {
              ...ph("picture", 1),
              geom: layout("ellipse"),
              stroke: layout(is.lineOf(rgb(SCHEME.accent2), 100)),
            }),
            is.table("st", layout(at(6)), {
              ...ph("object", 2),
              fill: layout(solid(rgb(SCHEME.accent1))),
            }),
          ],
        },
        {
          elements: [
            is.shape("lpic", own(at(5)), { ...ph("picture", 1), ...read }),
            is.shape("lo", own(at(6)), { ...ph("object", 2), ...read }),
          ],
        },
      ),
    };
  })(),

  {
    name: "R4 without any frame an element reads as the middle half, rounded down",
    doc: {
      settings: { size: [1000001, 914403] },
      ...one({
        elements: { a: PH("body", 1, { pos: "A" }), b: TEXT({ pos: "B" }) },
      }),
    },
    deck: {
      ...baseDeck({
        elements: [
          is.text("a", def([250000, 228600, 500000, 457201]), ph("body", 1)),
          is.text("b", def([250000, 228600, 500000, 457201])),
        ],
      }),
      size: [1000001, 914403],
    },
  },
];

const BODY_STYLE = {
  size: 3000,
  font: "+major",
  color: { c: "accent1" },
  bold: true,
  italic: true,
  underline: true,
  strike: true,
  align: "center",
  list: "bullet",
  bullet: "–",
  numbering: "a)",
  indent: 100,
  hanging: 50,
  lineSpacing: 90000,
  spaceBefore: 600,
  spaceAfter: 200,
};
/** What `BODY_STYLE` reads as where nothing nearer sets it. */
const STYLED = {
  size: master(3000),
  font: master("+major"),
  color: master(rgb(SCHEME.accent1)),
  bold: master(true),
  italic: master(true),
  underline: master(true),
  strike: master(true),
  align: master("center"),
  list: master("bullet"),
  bullet: master("–"),
  numbering: master("a)"),
  indent: master(100),
  hanging: master(50),
  lineSpacing: master(90000),
  spaceBefore: master(600),
  spaceAfter: master(200),
};

const styles: Case[] = [
  (() => {
    // The master's placeholder sets size and italic, the layout's size and colour.
    const onMaster = { ...STYLED, size: own(2800), italic: own(false) };
    const onLayout = {
      ...STYLED,
      size: own(2400),
      color: own(rgb(SCHEME.accent2)),
      italic: master(false),
    };
    const onSlide = {
      ...STYLED,
      size: own(2000),
      color: layout(rgb(SCHEME.accent2)),
      italic: master(false),
      align: own("right"),
    };
    const marked = {
      ...onSlide,
      size: own(4000),
      bold: own(false),
      color: own(rgb("#00FF00")),
      font: own("Inter"),
      underline: own(false),
    };
    const chars = (of: is.Obj) =>
      Object.fromEntries(Object.entries(of).filter(([key]) => key in is.CHARS));
    return {
      name: "R5 a property comes from the nearest place that sets it",
      doc: one(
        {
          elements: {
            sp: PH("body", 1, {
              levels: [{ size: 2000 }],
              body: [
                p(
                  [
                    "plain",
                    [
                      "marked",
                      {
                        size: { value: 4000 },
                        bold: { off: true },
                        color: { value: { c: "#00FF00" } },
                        font: { value: "Inter" },
                        underline: { off: true },
                      },
                    ],
                  ],
                  { align: "right" },
                ),
              ],
            }),
          },
        },
        { elements: { lp: PH("body", 1, { levels: [{ size: 2400, color: { c: "accent2" } }] }) } },
        {
          bodyStyle: [BODY_STYLE],
          elements: {
            mp: PH("body", 1, { frame: at(1), levels: [{ size: 2800, italic: false }] }),
          },
        },
      ),
      deck: baseDeck(
        {
          elements: [
            is.text("sp", master(at(1)), {
              ...ph("body", 1),
              body: [is.para([is.run("plain", chars(onSlide)), is.run("marked", chars(marked))], onSlide)],
            }),
          ],
        },
        {
          elements: [
            is.text("lp", master(at(1)), { ...ph("body", 1), body: is.empty(onLayout) }),
          ],
        },
        {
          elements: [is.text("mp", own(at(1)), { ...ph("body", 1), body: is.empty(onMaster) })],
        },
      ),
    };
  })(),

  {
    name: "R5 a level takes its level style, a missing one the last before it",
    doc: one(
      {
        elements: {
          sp: PH("body", 1, {
            pos: "A",
            frame: at(1),
            body: [0, 1, 2, 5].map((level) => p(["x"], level ? { level } : {})),
          }),
          tx: TEXT({
            pos: "B",
            frame: at(2),
            levels: [{ italic: true }],
            body: [p(["y"], { level: 3 })],
          }),
        },
      },
      {},
      {
        bodyStyle: [{ size: 3200, bold: true }, { size: 2800 }, { size: 2400 }],
        otherStyle: [{ size: 1400 }],
      },
    ),
    deck: baseDeck({
      elements: [
        is.text("sp", own(at(1)), {
          ...ph("body", 1),
          body: [
            is.line("x", { size: master(3200), bold: master(true) }),
            is.line("x", { size: master(2800), level: 1 }),
            is.line("x", { size: master(2400), level: 2 }),
            is.line("x", { size: master(2400), level: 5 }),
          ],
        }),
        is.text("tx", own(at(2)), {
          body: [is.line("y", { size: master(1400), italic: own(true), level: 3 })],
        }),
      ],
    }),
  },

  {
    name: "R5 the master's titleStyle, bodyStyle or otherStyle by the family",
    doc: one(
      {
        elements: {
          a: PH("centerTitle", 0, { pos: "A", frame: at(1), body: [p(["x"])] }),
          b: PH("subtitle", 1, { pos: "B", frame: at(1), body: [p(["x"])] }),
          c: PH("footer", 2, { pos: "C", frame: at(1), body: [p(["x"])] }),
          d: TEXT({ pos: "D", frame: at(1), body: [p(["x"])] }),
        },
      },
      {},
      {
        titleStyle: [{ size: 4400 }],
        bodyStyle: [{ size: 3200 }],
        otherStyle: [{ size: 1400 }],
      },
    ),
    deck: baseDeck({
      elements: [
        is.text("a", own(at(1)), {
          ...ph("centerTitle", 0),
          body: [is.line("x", { size: master(4400) })],
        }),
        is.text("b", own(at(1)), {
          ...ph("subtitle", 1),
          body: [is.line("x", { size: master(3200) })],
        }),
        is.text("c", own(at(1)), { ...ph("footer", 2), body: [is.line("x", { size: master(1400) })] }),
        is.text("d", own(at(1)), { body: [is.line("x", { size: master(1400) })] }),
      ],
    }),
  },

  (() => {
    const other = { size: master(1400), align: master("center") };
    const grid = {
      rows: [{ id: "r1", size: 1 }],
      cols: [{ id: "c1", size: 10 }],
      cells: [is.cell(0, 0, { body: [is.line("a", other)] })],
      blank: is.look({ body: is.empty(other) }),
    };
    const stored = TABLE(["V"], ["V"], { "r1:c1:a": { body: [p(["a"])] } });
    return {
      name: "R5 text in a table takes otherStyle and has no counterparts",
      doc: one(
        {
          elements: {
            t: { ...stored, ph: ["object", 1], pos: "A" },
            u: { ...stored, pos: "B", frame: at(2) },
          },
        },
        {
          elements: {
            lb: PH("object", 1, { frame: at(1), levels: [{ size: 2400 }] }),
          },
        },
        { bodyStyle: [{ size: 3200 }], otherStyle: [{ size: 1400, align: "center" }] },
      ),
      deck: baseDeck(
        {
          elements: [
            is.table("t", layout(at(1)), { ...ph("object", 1), ...grid }),
            is.table("u", own(at(2)), grid),
          ],
        },
        {
          elements: [
            is.text("lb", own(at(1)), { ...ph("object", 1), body: is.empty({ size: own(2400) }) }),
          ],
        },
      ),
    };
  })(),

  {
    name: "R5 notes have no level styles and their size is 1200",
    doc: one(
      { notes: [p(["note", ["big", { size: { value: 2000 } }]], { list: "bullet" })] },
      {},
      { otherStyle: [{ size: 1400, bold: true }], bodyStyle: [{ size: 3200, bold: true }] },
    ),
    deck: baseDeck({
      notes: [
        is.para([is.run("note", is.NOTES), is.run("big", { ...is.NOTES, size: own(2000) })], {
          ...is.NOTES,
          list: own("bullet"),
        }),
      ],
    }),
  },
];

/** A shape that sets `tx1` or `bg1`, as it reads with the colour `hex`. */
const tinted = (id: string, hex: string, words: string) =>
  is.shape(id, own(at(1)), {
    fill: own(solid(rgb(hex))),
    body: is.empty({ color: def(rgb(words)) }),
  });

const colours: Case[] = [
  (() => {
    const [white, dk2, accent1, accent2, accent3] = [
      SCHEME.lt1,
      SCHEME.dk2,
      SCHEME.accent1,
      SCHEME.accent2,
      SCHEME.accent3,
    ];
    const onSlide = (words: string) => ({
      bg: def(solid(rgb(accent3))),
      under: [
        { ...tinted("m", words, words), page: "m1" },
        { ...tinted("l", accent3, words), page: "l1" },
      ],
    });
    return {
      name: "R6 one colorMap for everything shown on a slide, name by name",
      doc: {
        pages: {
          m1: MASTER({
            colorMap: { tx1: "dk2" },
            elements: { m: SHAPE({ frame: at(1), fill: fill("tx1") }) },
          }),
          l1: LAYOUT({
            colorMap: { tx1: "accent1", bg1: "accent3" },
            elements: { l: SHAPE({ frame: at(1), fill: fill("bg1") }) },
          }),
          s1: SLIDE({ pos: "A", colorMap: { tx1: "accent2" } }),
          s2: SLIDE({ pos: "B" }),
        },
      },
      deck: deck({
        masters: [
          masterPage("m1", { bg: def(solid(rgb(white))), elements: [tinted("m", dk2, dk2)] }),
        ],
        layouts: [
          layoutPage("l1", "m1", {
            bg: def(solid(rgb(accent3))),
            elements: [tinted("l", accent3, accent1)],
          }),
        ],
        slides: [
          slidePage("s1", "l1", "m1", onSlide(accent2)),
          slidePage("s2", "l1", "m1", onSlide(accent1)),
        ],
      }),
    };
  })(),

  {
    name: "R6 tint, shade, mod, off and alpha of a colour",
    doc: one({
      elements: {
        a: SHAPE({
          frame: at(1),
          pos: "A",
          fill: { type: "solid", color: { c: "accent2", mod: 50000 } },
          stroke: { type: "solid", color: { c: "#808080", shade: 50000 }, width: 1 },
        }),
        b: SHAPE({
          frame: at(1),
          pos: "B",
          fill: {
            type: "gradient",
            angle: 5400000,
            stops: [
              [0, { c: "accent1", mod: 40000, off: 60000 }],
              [100000, { c: "#808080", tint: 50000, alpha: 50000 }],
            ],
          },
        }),
      },
    }),
    deck: baseDeck({
      elements: [
        is.shape("a", own(at(1)), {
          fill: own(solid(rgb("#632523"))),
          stroke: own(is.lineOf(rgb("#5C5C5C"), 1)),
        }),
        is.shape("b", own(at(1)), {
          fill: own({
            type: "gradient",
            angle: 5400000,
            stops: [
              [0, rgb("#B9CDE5")],
              [100000, rgb("#CDCDCD", 50000)],
            ],
          }),
        }),
      ],
    }),
  },
];

const numbered = (text: string, sign: string | null, over: is.Obj = {}) => ({
  ...is.line(text, { list: own("number"), ...over }),
  ...(sign ? { sign } : {}),
});
const item = (text: string, attrs: is.Obj = {}) => p([text], { list: "number", ...attrs });

const numbers: Case[] = [
  (() => {
    const inCell = [numbered("one", "1.")];
    return {
      name: "R10 a numbered paragraph goes on from the one before it on its level",
      doc: one({
        elements: {
          a: TEXT({
            frame: at(1),
            pos: "A",
            body: [
              item("one"),
              item("two"),
              item("sub", { level: 1, numbering: "a." }),
              item("three"),
              p(["no"]),
              item("again", { start: 5 }),
            ],
          }),
          b: TEXT({
            frame: at(1),
            pos: "B",
            levels: [{ list: "number", numbering: "i." }],
            body: [p(["x"]), p(["y"])],
          }),
          t: TABLE(
            ["V"],
            ["V"],
            { "r1:c1:a": { body: [item("one")] }, "r1:c1:b": { body: [item("one")] } },
            { frame: at(1), pos: "C" },
          ),
        },
      }),
      deck: baseDeck({
        elements: [
          is.text("a", own(at(1)), {
            body: [
              numbered("one", "1."),
              numbered("two", "2."),
              numbered("sub", "a.", { level: 1, numbering: own("a.") }),
              numbered("three", "3."),
              is.line("no"),
              { ...numbered("again", "5."), start: 5 },
            ],
          }),
          is.text("b", own(at(1)), {
            body: ["i.", "ii."].map((sign, at) => ({
              ...is.line("xy"[at], { list: own("number"), numbering: own("i.") }),
              sign,
            })),
          }),
          is.table("t", own(at(1)), {
            rows: [{ id: "r1", size: 1 }],
            cols: [{ id: "c1", size: 10 }],
            cells: [is.cell(0, 0, { body: [...inCell, ...inCell] })],
          }),
        ],
      }),
    };
  })(),

  {
    name: "R11 a crop is kept, also a side that lies outside the picture",
    doc: {
      images: { i1: [PICTURE, 640, 480] },
      ...one({
        elements: {
          a: IMAGE({ frame: at(1), pos: "A", image: "i1", crop: [25000, 0, -50000, 10000] }),
          b: IMAGE({ frame: at(1), pos: "B", image: "i1", alpha: 40000 }),
        },
      }),
    },
    deck: baseDeck(
      {
        elements: [
          is.picture("a", own(at(1)), { image: "i1", crop: [25000, 0, -50000, 10000] }),
          is.picture("b", own(at(1)), { image: "i1", alpha: 40000 }),
        ],
      },
      {},
      {},
      { i1: { src: PICTURE, width: 640, height: 480 } },
    ),
  },
];

export const cases: Case[] = [...counterparts, ...styles, ...colours, ...numbers];
