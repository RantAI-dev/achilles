// R1, R2, R3, R9 and R12: what is read, under which parents, in which order, and what an absent
// key reads as.

import { fill, IMAGE, LAYOUT, LINE, MASTER, one, p, set, SHAPE, SLIDE, stroke, TEXT, type Case } from "./documents";
import * as is from "./expect";
import { SCHEME, def, deck, layoutPage, masterPage, own, rgb, slidePage, solid } from "./expect";

const BLOB = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
const PICTURE = { src: `/v1/blobs/${BLOB}`, width: 640, height: 480 };
const AT = [1, 2, 3, 4];

const baseDeck = (slide = {}, layout = {}, master = {}) =>
  deck({
    masters: [masterPage("m1", master)],
    layouts: [layoutPage("l1", "m1", layout)],
    slides: [slidePage("s1", "l1", "m1", slide)],
  });

const numberBox = TEXT({ body: [p([{ element: "slideNumber" }])] });
const numberRead = (shown: string) => is.text("num", own(AT), { body: [is.para([is.slideNumber(shown)])] });

const numbers: Case = {
  name: "R13 a slide number is the place of its slide among those not deleted",
  doc: {
    pages: {
      m1: MASTER({ elements: { num: { ...numberBox, frame: AT } } }),
      l1: LAYOUT(),
      gone: SLIDE({ pos: "A", deleted: true }),
      first: SLIDE({ pos: "B", hidden: true }),
      second: SLIDE({
        pos: "C",
        notes: [p([{ element: "slideNumber" }])],
        elements: {
          t: TEXT({ frame: AT, body: [p(["Page ", { element: "slideNumber" }])] }),
        },
      }),
    },
  },
  deck: deck({
    // A layout or master shown alone has no place.
    masters: [masterPage("m1", { elements: [numberRead("#")] })],
    layouts: [layoutPage("l1", "m1")],
    slides: [
      slidePage("first", "l1", "m1", { hidden: true, under: [{ ...numberRead("1"), page: "m1" }] }),
      slidePage("second", "l1", "m1", {
        elements: [
          is.text("t", own(AT), { body: [is.para([is.run("Page "), is.slideNumber("2")])] }),
        ],
        under: [{ ...numberRead("2"), page: "m1" }],
        notes: [is.para([{ ...is.slideNumber("2"), ...is.NOTES }], is.NOTES)],
      }),
    ],
  }),
};

export const cases: Case[] = [
  numbers,
  { name: "an empty document", doc: {}, deck: deck() },

  {
    name: "R1 what a reader does not know is skipped",
    doc: {
      settings: { theme: "dark" },
      ...one(
        {
          flavour: "x",
          elements: {
            a: TEXT({
              frame: AT,
              glow: 3,
              body: [
                p(["kept", ["marked", { superscript: {} }], { element: "emoji" }], { dir: "rtl" }),
                { name: "heading", content: ["not a paragraph"] },
              ],
            }),
          },
        },
        { transition: { type: "fade" } },
      ),
    },
    deck: baseDeck({
      elements: [
        is.text("a", own(AT), { body: [is.para([is.run("kept"), is.run("marked")])] }),
      ],
    }),
  },

  {
    name: "R1 a part or value that breaks its rule is left out and counted",
    doc: {
      settings: { size: [1, 1] },
      images: { i1: ["https://example.com/a.png", 1, 1] },
      pages: {
        m1: MASTER(),
        l1: LAYOUT(),
        s1: SLIDE({
          name: 5,
          hidden: false,
          elements: {
            a: TEXT({
              frame: [1, 2, 3],
              rot: 21600000,
              fill: { type: "solid" },
              body: [p([["kept", { size: { value: 5 } }]], { level: 9 })],
            }),
            b: { kind: "text", body: [{}] },
            c: { kind: "chart", pos: "V" },
            "bad id!": TEXT(),
          },
        }),
        s2: { type: "slide", parent: "l1", notes: [{}], elements: {} },
        h1: { type: "handout", pos: "V" },
      },
    },
    deck: baseDeck({
      elements: [is.text("a", def(is.MIDDLE), { body: [is.line("kept")] })],
    }),
    // size, image, name, hidden, frame, rot, fill, level, mark, element without pos, kind,
    // element id, page without pos, page type.
    skipped: 14,
  },

  {
    name: "R2 a slide without a usable parent takes the first layout of the first master",
    doc: {
      pages: {
        m1: MASTER({ pos: "B" }),
        m2: MASTER({ pos: "A" }),
        l1: LAYOUT({ pos: "A" }),
        l2: LAYOUT({ parent: "m2", pos: "V" }),
        l3: LAYOUT({ parent: "m2", pos: "C" }),
        l0: LAYOUT({ parent: "m2", pos: "A", deleted: true }),
        s1: { type: "slide", pos: "A", notes: [{}], elements: {} },
        s2: SLIDE({ pos: "B", parent: "gone" }),
        s3: SLIDE({ pos: "C", parent: "l0" }),
        s4: SLIDE({ pos: "D", parent: "m1" }),
        s5: SLIDE({ pos: "E", parent: "s5" }),
        s6: SLIDE({ pos: "F", parent: "l1" }),
      },
    },
    deck: deck({
      masters: [masterPage("m2"), masterPage("m1")],
      layouts: [layoutPage("l3", "m2"), layoutPage("l2", "m2"), layoutPage("l1", "m1")],
      slides: [
        ...["s1", "s2", "s3", "s4", "s5"].map((id) => slidePage(id, "l3", "m2")),
        slidePage("s6", "l1", "m1"),
      ],
    }),
  },

  {
    name: "R2 a layout without a usable master takes the first master",
    doc: {
      pages: {
        m1: MASTER({ pos: "A" }),
        m2: MASTER({ pos: "B", deleted: true }),
        l1: { type: "layout", pos: "A", elements: {} },
        l2: LAYOUT({ pos: "B", parent: "m2" }),
        l3: LAYOUT({ pos: "C", parent: "l1" }),
        l4: LAYOUT({ pos: "D", parent: "gone" }),
        s1: SLIDE({ parent: "l2" }),
      },
    },
    deck: deck({
      masters: [masterPage("m1")],
      layouts: ["l1", "l2", "l3", "l4"].map((id) => layoutPage(id, "m1")),
      slides: [slidePage("s1", "l2", "m1")],
    }),
  },

  {
    name: "R2 first is among the deleted when every one of them is deleted",
    doc: {
      pages: {
        m1: MASTER({ pos: "B", deleted: true }),
        m2: MASTER({ pos: "A", deleted: true }),
        l1: LAYOUT({ pos: "A", deleted: true }),
        l2: LAYOUT({ pos: "C", parent: "m2", deleted: true }),
        s1: { type: "slide", pos: "V", notes: [{}], elements: {} },
      },
    },
    // l1 has a deleted master, so it is a layout of the first master too, and the first of them.
    deck: deck({
      masters: [masterPage("m2", { deleted: true })],
      layouts: [layoutPage("l1", "m2", { deleted: true })],
      slides: [slidePage("s1", "l1", "m2")],
    }),
  },

  {
    name: "R3 the master's, the layout's and the slide's elements, each by pos then id",
    doc: {
      pages: {
        m1: MASTER({
          elements: {
            mb: SHAPE({ frame: AT }),
            ma: SHAPE({ frame: AT }),
            "m-ph": { kind: "text", pos: "A", ph: ["title", 0], frame: AT, body: [{}] },
            "m-del": SHAPE({ frame: AT, pos: "A", deleted: true }),
          },
        }),
        l1: LAYOUT({
          elements: {
            lz: SHAPE({ frame: AT, pos: "A" }),
            "l-ph": { kind: "text", pos: "B", ph: ["body", 1], frame: AT, body: [{}] },
          },
        }),
        s1: SLIDE({
          elements: { s2: SHAPE({ frame: AT, pos: "A" }), s1: SHAPE({ frame: AT, pos: "B" }) },
        }),
      },
    },
    deck: baseDeck(
      {
        elements: [is.shape("s2", own(AT)), is.shape("s1", own(AT))],
        under: [
          { ...is.shape("ma", own(AT)), page: "m1" },
          { ...is.shape("mb", own(AT)), page: "m1" },
          { ...is.shape("lz", own(AT)), page: "l1" },
        ],
      },
      { elements: [is.shape("lz", own(AT)), is.text("l-ph", own(AT), { ph: ["body", 1] })] },
      {
        elements: [
          is.text("m-ph", own(AT), { ph: ["title", 0] }),
          is.shape("ma", own(AT)),
          is.shape("mb", own(AT)),
        ],
      },
    ),
  },

  ...(["s1", "l1"] as const).map((hiding): Case => {
    const onSlide = hiding === "s1";
    const layers = {
      m1: MASTER({ elements: { m: SHAPE({ frame: AT }) } }),
      l1: LAYOUT({ elements: { l: SHAPE({ frame: AT }) }, hideParent: !onSlide || undefined }),
      s1: SLIDE({ hideParent: onSlide || undefined }),
    };
    for (const page of Object.values(layers)) {
      if (page.hideParent === undefined) delete page.hideParent;
    }
    return {
      name: onSlide
        ? "R3 hideParent on a slide leaves out the layout and the master"
        : "R3 hideParent on a layout leaves out the master",
      doc: { pages: layers },
      deck: baseDeck(
        {
          hideParent: onSlide,
          under: onSlide ? [] : [{ ...is.shape("l", own(AT)), page: "l1" }],
        },
        { hideParent: !onSlide, elements: [is.shape("l", own(AT))] },
        { elements: [is.shape("m", own(AT))] },
      ),
    };
  }),

  {
    name: "R9 a group needs two elements that are not deleted",
    doc: one({
      elements: {
        a: SHAPE({ frame: AT, pos: "A", group: "g1" }),
        b: SHAPE({ frame: AT, pos: "B", group: "g1" }),
        c: SHAPE({ frame: AT, pos: "C", group: "g2" }),
        d: SHAPE({ frame: AT, pos: "D", group: "g2" }),
      },
    }),
    then: [set(["s1", "elements", "d"], "deleted", true)],
    deck: baseDeck({
      elements: [
        is.shape("a", own(AT), { group: "g1" }),
        is.shape("b", own(AT), { group: "g1" }),
        is.shape("c", own(AT)),
      ],
    }),
  },

  {
    name: "R9 a picture or fill that names no entry is an empty box",
    doc: {
      images: { i1: [PICTURE.src, 640, 480] },
      ...one({
        bg: { type: "image", image: "i9" },
        elements: {
          a: IMAGE({ frame: AT, pos: "A", image: "i1" }),
          b: IMAGE({ frame: AT, pos: "B", image: "i9" }),
          c: SHAPE({
            frame: AT,
            pos: "C",
            fill: { type: "image", image: "i1", mode: "tile", alpha: 5000 },
          }),
          d: SHAPE({ frame: AT, pos: "D", fill: { type: "image", image: "i9" } }),
        },
      }),
    },
    deck: {
      ...baseDeck({
        bg: own({ type: "image", image: null, mode: "stretch", alpha: 100000 }),
        elements: [
          is.picture("a", own(AT), { image: "i1" }),
          is.picture("b", own(AT)),
          is.shape("c", own(AT), {
            fill: own({ type: "image", image: "i1", mode: "tile", alpha: 5000 }),
          }),
          is.shape("d", own(AT), {
            fill: own({ type: "image", image: null, mode: "stretch", alpha: 100000 }),
          }),
        ],
      }),
      images: { i1: PICTURE },
    },
  },

  {
    name: "R9 a link to a page that is deleted or no slide does nothing",
    doc: {
      pages: {
        m1: MASTER(),
        l1: LAYOUT(),
        s1: SLIDE({
          pos: "A",
          elements: {
            a: TEXT({ frame: AT, pos: "A", link: { page: "s2" } }),
            b: TEXT({ frame: AT, pos: "B", link: { page: "s3" } }),
            c: TEXT({ frame: AT, pos: "C", link: { page: "l1" } }),
            d: TEXT({ frame: AT, pos: "D", link: { page: "gone" } }),
            e: TEXT({ frame: AT, pos: "E", link: { href: "https://example.com" } }),
            f: TEXT({
              frame: AT,
              pos: "F",
              body: [
                p([
                  ["to two", { link: { page: "s2" } }],
                  ["to three", { link: { page: "s3" } }],
                  ["out", { link: { href: "/docs" } }],
                ]),
              ],
            }),
          },
        }),
        s2: SLIDE({ pos: "B" }),
        s3: SLIDE({ pos: "C" }),
      },
    },
    then: [set(["s3"], "deleted", true)],
    deck: deck({
      masters: [masterPage("m1")],
      layouts: [layoutPage("l1", "m1")],
      slides: [
        slidePage("s1", "l1", "m1", {
          elements: [
            is.text("a", own(AT), { link: { page: "s2" } }),
            is.text("b", own(AT)),
            is.text("c", own(AT)),
            is.text("d", own(AT)),
            is.text("e", own(AT), { link: { href: "https://example.com" } }),
            is.text("f", own(AT), {
              body: [
                is.para([
                  is.run("to two", { link: { page: "s2" } }),
                  is.run("to three"),
                  is.run("out", { link: { href: "/docs" } }),
                ]),
              ],
            }),
          ],
        }),
        slidePage("s2", "l1", "m1"),
      ],
    }),
  },

  {
    name: "R9 a shape name is kept as stored, also one that no reader draws",
    doc: one({
      elements: {
        a: SHAPE({ frame: AT, pos: "A", geom: "cloud" }),
        b: SHAPE({ frame: AT, pos: "B", geom: "futureStar" }),
      },
    }),
    deck: baseDeck({
      elements: [
        is.shape("a", own(AT), { geom: own("cloud") }),
        is.shape("b", own(AT), { geom: own("futureStar") }),
      ],
    }),
  },

  {
    name: "R12 what an absent key reads as",
    doc: {
      images: { i1: [PICTURE.src, 640, 480] },
      pages: {
        m1: MASTER(),
        m2: MASTER({ pos: "W", bg: fill("accent2") }),
        l1: LAYOUT({ bg: fill("accent1") }),
        l2: LAYOUT({ pos: "W", parent: "m2" }),
        l3: LAYOUT({ pos: "X" }),
        z: SLIDE({
          pos: "A",
          transition: { type: "fade" },
          hidden: true,
          elements: {
            ln: LINE({ frame: AT, pos: "A" }),
            lm: LINE({
              frame: AT,
              pos: "B",
              geom: "bentConnector3",
              adjust: [5000],
              ends: ["oval", "arrow"],
              stroke: stroke("#000000", 0),
            }),
            im: IMAGE({ frame: AT, pos: "C", image: "i1" }),
            fl: SHAPE({ frame: AT, pos: "D", fill: { type: "image", image: "i1" } }),
            al: SHAPE({
              frame: AT,
              pos: "E",
              name: "Title box",
              alt: "A box\nwith two lines",
              fill: fill("#000000"),
              stroke: { ...stroke("#000000", 9), dash: "dot" },
              fit: [62500, 20000],
            }),
          },
        }),
        b: SLIDE({ pos: "B", parent: "l3", name: "Last" }),
        a: SLIDE({ pos: "B", parent: "l2", transition: { type: "wipe", ms: 200 } }),
      },
    },
    deck: {
      ...deck({
        masters: [
          masterPage("m1"),
          masterPage("m2", { bg: own(solid(rgb(SCHEME.accent2))) }),
        ],
        layouts: [
          layoutPage("l1", "m1", { bg: own(solid(rgb(SCHEME.accent1))) }),
          layoutPage("l3", "m1"),
          layoutPage("l2", "m2", { bg: is.master(solid(rgb(SCHEME.accent2))) }),
        ],
        slides: [
          slidePage("z", "l1", "m1", {
            bg: is.layout(solid(rgb(SCHEME.accent1))),
            transition: { type: "fade", ms: 500 },
            hidden: true,
            elements: [
              is.connector("ln", own(AT)),
              is.connector("lm", own(AT), {
                geom: own("bentConnector3"),
                adjust: own([5000]),
                ends: ["oval", "arrow"],
                stroke: own(is.lineOf(rgb("#000000"), 0)),
              }),
              is.picture("im", own(AT), { image: "i1" }),
              is.shape("fl", own(AT), {
                fill: own({ type: "image", image: "i1", mode: "stretch", alpha: 100000 }),
              }),
              is.shape("al", own(AT), {
                name: "Title box",
                alt: "A box\nwith two lines",
                fill: own(solid(rgb("#000000"))),
                stroke: own(is.lineOf(rgb("#000000"), 9, "dot")),
                fit: own([62500, 20000]),
              }),
            ],
          }),
          slidePage("a", "l2", "m2", {
            bg: is.master(solid(rgb(SCHEME.accent2))),
            transition: { type: "wipe", ms: 200 },
          }),
          slidePage("b", "l3", "m1", { name: "Last" }),
        ],
      }),
      images: { i1: PICTURE },
    },
  },
];
