# Slides documents

The shape of a Slides document, the rules a client follows when it writes one and the rules a reader
follows when it reads one.

Comment threads on a slide or an object of a deck are in [doc-comments.md](doc-comments.md#slides).

A value in this page is one plain value. No value holds a buffer or a BigInt. A "whole" number has no
fraction. Lengths are EMU (914,400 to the inch, 12,700 to the point), angles are 1/60000 of a degree,
font sizes are 1/100 of a point, and "permille" is 1/1000 of a percent, so 100,000 is all of it. A
"control character" is one of the Unicode category Cc. "Only `true`" means that you delete the key to
turn it off.

## Ids, positions and names

- An **id** is 1 to 16 characters of `[A-Za-z0-9_-]`. The seed and the server's import write ids of at
  most 5 characters. A client makes random ids of 8 to 16 characters, so the two never meet.
- A **position** (`pos`) is 1 to 256 characters of `[0-9A-Za-z]`, compared byte by byte. The last
  character is never `0`. Equal positions sort by id, byte by byte.
- A **font** is 1 to 64 UTF-16 units without control characters. `+major` and `+minor` are the fonts
  of the theme.
- A **name** is 1 to 255 UTF-16 units without control characters.

## Roots

| Root | Type | Value |
|---|---|---|
| `settings` | Map | `size`: `[w, h]`, whole, 914,400 to 51,206,400 each. Absent reads as `[12192000, 6858000]` |
| `images` | Map | image id to `[src, width, height]`. `src` is `/v1/blobs/<lowercase uuid>`, the sides are whole pixels, 1 to 16,384. Written once: never changed, never deleted. The server takes a new entry only when its blob is registered on this deck |
| `pages` | Map | page id to page Map |

There is no other root, and no key that this page does not name.

The page, element, row, column and cell Maps, the `elements`, `rows`, `cols` and `cells` Maps, and
`notes` and `body` are shared types. A shared type is never deleted and never replaced. The update
that makes a page, element, row, column or cell also gives it every required key and nested type.
Keys marked "fixed" are written then and never again.

A deleted page or element stays stored, and so does every picture, because an undo or a person who is
offline may bring it back. Its pictures therefore still count toward the storage of the
organization.

## Page

| Key | On | Value |
|---|---|---|
| `type` | all, required, fixed | `slide`, `layout`, `master` |
| `pos` | all, required | position: slides among slides, layouts among those of their master, masters among masters |
| `parent` | slide and layout, required | page id: the layout of a slide, the master of a layout |
| `deleted` | all | only `true` |
| `hidden` | slide | only `true`: skipped when presenting |
| `hideParent` | slide, layout | only `true`: the drawings of the layout and the master are not shown |
| `name` | all | name |
| `bg` | all | fill. Absent means the parent's |
| `transition` | slide | `{"type": "none", "fade", "push" or "wipe", "ms"?: whole, 100 to 10,000}` |
| `colors` | master, required | map of exactly `dk1 lt1 dk2 lt2 accent1 accent2 accent3 accent4 accent5 accent6 hlink folHlink`, each `#RRGGBB` |
| `colorMap` | all | map with any of `bg1 tx1 bg2 tx2 accent1 accent2 accent3 accent4 accent5 accent6 hlink folHlink`, each to a name of `colors` |
| `fonts` | master, required | `{"major": font, "minor": font}`, here without `+major` or `+minor` |
| `titleStyle`, `bodyStyle`, `otherStyle` | master | level styles |
| `notes` | slide, required, fixed | XmlFragment, a text body |
| `elements` | all, required, fixed | Map of element id to element Map |

## Element

| Key | On | Value |
|---|---|---|
| `kind` | all, required, fixed | `text`, `shape`, `line`, `image`, `table` |
| `ph` | text, shape, image, table; fixed | `[role, index]`. The role is `title`, `centerTitle`, `subtitle`, `body`, `object`, `picture`, `date`, `footer` or `number`. The index is whole, 0 to 4,294,967,295 |
| `pos` | all, required | position. A later one is drawn on top |
| `deleted` | all | only `true` |
| `frame` | all; required without `ph` | `[x, y, w, h]`, whole. x and y are -51,206,400 to 51,206,400, w and h are 0 to 51,206,400. The box before turning. It can be deleted only on an element with `ph`, which then takes the frame of its layout |
| `rot` | all but table | whole, 0 to 21,599,999, clockwise around the middle of the frame |
| `flip` | all but table | `h`, `v`, `hv` |
| `group` | all | id shared by the elements of one group. One level |
| `name`, `alt` | all | `name`: a name. `alt`: 1 to 1,024 UTF-16 units, no control character but the line feed |
| `link` | text, shape, image | link |
| `fill` | text, shape, table | fill |
| `stroke` | text, shape, line, image | line style |
| `geom` | shape, required; line, image | shape name, on a line one of the line names. Absent is `straight` on a line and `rect` on an image |
| `adjust` | shape, line, image | 1 to 8 whole numbers, -2,147,483,648 to 2,147,483,647, in PowerPoint's order |
| `ends` | line | `[start, end]`, each `none`, `triangle`, `stealth`, `diamond`, `oval`, `arrow` |
| `image` | image; required without `ph` | image id. It may change to another entry. It can be deleted only on an element with `ph` |
| `crop` | image | `[left, top, right, bottom]`, whole permille, -1,000,000 to 100,000. left + right and top + bottom are under 100,000 |
| `alpha` | image | whole permille, 0 to 100,000 |
| `inset` | text, shape | `[left, top, right, bottom]`, whole, 0 to 51,206,400 |
| `vAlign` | text, shape | `top`, `middle`, `bottom` |
| `fit` | text, shape | `none`, `grow`, or `[fontScale, spaceCut]`, whole permille, 1,000 to 100,000 and 0 to 100,000 |
| `levels` | text, shape | level styles |
| `body` | text, shape, required, fixed | XmlFragment, a text body |
| `headerRow` | table | only `true` |
| `rows`, `cols` | table, required, fixed | Map of id to a row or column Map |
| `cells` | table, required, fixed | Map of `rowId:colId:nonce` to cell Map. The nonce is an id |

## Row and column

| Key | On | Value |
|---|---|---|
| `pos` | required | position |
| `size` | required | height of a row or width of a column: EMU, whole, 1 to 51,206,400 |
| `deleted` | | only `true` |

## Cell

| Key | On | Value |
|---|---|---|
| `body` | required, fixed | XmlFragment, a text body |
| `fill` | | fill |
| `vAlign` | | `top`, `middle`, `bottom` |
| `inset` | | `[left, top, right, bottom]`, whole, 0 to 51,206,400 |
| `spanTo` | | `[rowId, colId]`, the last corner of a merge |
| `borderTop`, `borderRight`, `borderBottom`, `borderLeft` | | line styles |

## Values

- **Theme colour names** are the twelve of `colors` and `bg1 tx1 bg2 tx2`.
- **Colour:** `{"c": "#RRGGBB" or a theme colour name}` with any of `tint`, `shade`, `alpha` (whole
  permille, 0 to 100,000), `mod` (0 to 1,000,000) and `off` (-100,000 to 100,000).
- **Fill**, one of:
  - `{"type": "none"}`
  - `{"type": "solid", "color": colour}`
  - `{"type": "gradient", "angle": whole, 0 to 21,599,999, "stops": [[place, colour], ...]}` with
    2 to 10 stops. Places are whole permille, 0 to 100,000, and never fall.
  - `{"type": "image", "image": image id, "mode"?: "stretch", "cover" or "tile", "alpha"?: permille}`
- **Line style:** `{"type": "none"}`, or `{"type": "solid", "color": colour, "width": whole, 0 to
  20,116,800, "dash"?: "dash", "dot", "dashDot" or "longDash"}`.
- **Link:** `{"href": URL}` or `{"page": page id}`. The URL follows the rule of Docs, below, and is
  stored as written.
- **Level styles:** 1 to 9 maps, for levels 0 to 8. Each has any of `size` (whole, 100 to 400,000),
  `font`, `color` (a colour), `bold`, `italic`, `underline`, `strike` (`true` or `false`) and the
  attributes of a paragraph except `level` and `start`. A level style has no `null`: it leaves out a
  key that it does not set.

The URL rule of Docs, in this order:

1. The URL is at most 2,048 bytes of UTF-8, counted as it is written.
2. A copy is checked. U+0000 to U+001F and spaces are cut from both ends of it, and every tab, line
   feed and carriage return inside it is taken out.
3. The copy is not empty, and has no U+0000 to U+001F and no U+007F.
4. A `#` at the start is allowed. So is a `/` at the start that no `/` and no `\` follows. A `\` at
   the start is refused.
5. Anything else is a scheme, `:` and at least one more character. The scheme is `http`, `https`,
   `mailto` or `tel`, in any mix of capital and small letters. After `http:` and `https:` come `//`
   and then a character that is neither `/` nor `\`.

## Text body

A text body is an XmlFragment whose children are `paragraph` elements only. An empty body reads as one
empty paragraph.

| Attribute | Value |
|---|---|
| `align` | `left`, `center`, `right`, `justify` |
| `level` | whole, 0 to 8 |
| `list` | `none`, `bullet`, `number` |
| `bullet` | 1 to 4 UTF-16 units without control characters: the sign of a bullet |
| `numbering` | `1.`, `1)`, `a.`, `a)`, `A.`, `A)`, `i.`, `I.` |
| `start` | whole, 1 to 32,767 |
| `indent`, `hanging` | whole EMU, 0 to 51,206,400: where the text starts, and how far the first line or the sign stands left of it |
| `lineSpacing` | whole permille, 10,000 to 1,000,000 |
| `spaceBefore`, `spaceAfter` | whole, 1/100 point, 0 to 158,400 |

On a paragraph, `null` means that the attribute is absent.

A paragraph holds text and the elements `hardBreak` and `slideNumber`, which have no attributes and
no content. The marks are:

| Mark | Value |
|---|---|
| `bold`, `italic`, `underline`, `strike` | `{}` or `{"off": false}` for on, `{"off": true}` against a level style that sets it |
| `link` | a link |
| `color` | `{"value": colour}` |
| `size` | `{"value": whole, 100 to 400,000}` |
| `font` | `{"value": font}` |

Each mark is a format of its own. Writing `null` ends a mark. When the JSON of a mark's value holds
a key twice, the last one counts.

## Shape names

The names are those of OOXML `prstGeom`, with the same spelling. The `geom` of a shape and of an image
takes one of these, which are all 177 names of the standard that are not lines:

```text
lineInv triangle rtTriangle rect diamond parallelogram trapezoid nonIsoscelesTrapezoid pentagon
hexagon heptagon octagon decagon dodecagon star4 star5 star6 star7 star8 star10 star12 star16 star24
star32 roundRect round1Rect round2SameRect round2DiagRect snipRoundRect snip1Rect snip2SameRect
snip2DiagRect plaque ellipse teardrop homePlate chevron pieWedge pie blockArc donut noSmoking
rightArrow leftArrow upArrow downArrow stripedRightArrow notchedRightArrow bentUpArrow
leftRightArrow upDownArrow leftUpArrow leftRightUpArrow quadArrow leftArrowCallout rightArrowCallout
upArrowCallout downArrowCallout leftRightArrowCallout upDownArrowCallout quadArrowCallout bentArrow
uturnArrow circularArrow leftCircularArrow leftRightCircularArrow curvedRightArrow curvedLeftArrow
curvedUpArrow curvedDownArrow swooshArrow cube can lightningBolt heart sun moon smileyFace
irregularSeal1 irregularSeal2 foldedCorner bevel frame halfFrame corner diagStripe chord arc
leftBracket rightBracket leftBrace rightBrace bracketPair bracePair callout1 callout2 callout3
accentCallout1 accentCallout2 accentCallout3 borderCallout1 borderCallout2 borderCallout3
accentBorderCallout1 accentBorderCallout2 accentBorderCallout3 wedgeRectCallout
wedgeRoundRectCallout wedgeEllipseCallout cloudCallout cloud ribbon ribbon2 ellipseRibbon
ellipseRibbon2 leftRightRibbon verticalScroll horizontalScroll wave doubleWave plus flowChartProcess
flowChartDecision flowChartInputOutput flowChartPredefinedProcess flowChartInternalStorage
flowChartDocument flowChartMultidocument flowChartTerminator flowChartPreparation
flowChartManualInput flowChartManualOperation flowChartConnector flowChartPunchedCard
flowChartPunchedTape flowChartSummingJunction flowChartOr flowChartCollate flowChartSort
flowChartExtract flowChartMerge flowChartOfflineStorage flowChartOnlineStorage flowChartMagneticTape
flowChartMagneticDisk flowChartMagneticDrum flowChartDisplay flowChartDelay
flowChartAlternateProcess flowChartOffpageConnector actionButtonBlank actionButtonHome
actionButtonHelp actionButtonInformation actionButtonForwardNext actionButtonBackPrevious
actionButtonEnd actionButtonBeginning actionButtonReturn actionButtonDocument actionButtonSound
actionButtonMovie gear6 gear9 funnel mathPlus mathMinus mathMultiply mathDivide mathEqual
mathNotEqual cornerTabs squareTabs plaqueTabs chartX chartStar chartPlus
```

A line takes one of these:

```text
straight bentConnector2 bentConnector3 bentConnector4 bentConnector5 curvedConnector2
curvedConnector3 curvedConnector4 curvedConnector5
```

`straight` is OOXML `line` or `straightConnector1`.

## Limits

| What | Limit |
|---|---|
| One update | 1,048,576 bytes |
| Document | 16,777,216 bytes |
| Yjs blocks | 300,000 |
| Slides not deleted | 500 |
| Pages stored | 2,000 |
| Masters stored | 20 |
| Layouts stored | 200 |
| Elements not deleted on a page | 500 |
| Elements stored | 20,000 |
| Rows not deleted in a table | 75 |
| Columns not deleted in a table | 75 |
| Rows stored in a table | 300 |
| Columns stored in a table | 300 |
| Cells stored in a table | 10,000 |
| Cells stored in a deck | 40,000 |
| Images | 2,000 |
| Paragraphs in a body | 1,000 |
| UTF-16 units in a body | 32,767 |
| Characters of a position | 256 |
| Search text | 1 MiB |
| One transaction | 512 KiB |

An update may not raise a count past its limit. A count that is already past it may stay or fall.
Between two syncs a client adds at most half of the room that was left at the last one, and at least
one, so two people who are offline at once both fit. Among the units of a body a hard break, a
slide number and an empty text count as one each. The server counts Yjs blocks as an estimate and
recounts when it passes the limit, so a deck near it may be refused a little early. A deck past it
takes nothing that leaves it there.

## First content

The seed is one committed update of client id 1: a master, six layouts (title, title and content,
section, two contents, title only, empty) and one title slide. An empty document reads as the seed. A
client that opens an empty deck sends exactly those bytes as their own frame before its first edit.
The server refuses any other first content, and new blocks of client id 1 after that. The import
writes as client id 2.

The bytes of the seed are in `crates/achilles-slides/tests/fixtures/slide-seed.v1.bin`.

## Presence

While a deck is open, the AWARENESS state of a person ([realtime.md](realtime.md)) is one JSON
object of at most 4,096 bytes:

```text
{ page, sel?: id[] (at most 50),
  drag?: { by: [dx, dy] } | { to: { id: [x, y, w, h, rot] } (at most 20) },
  cursor?: { body: elementId | elementId + '/' + cellKey | 'notes', anchor, head } }
```

- `page` is always sent.
- Lengths are EMU and `rot` is in 1/60000 of a degree.
- `anchor` and `head` are relative positions of Yjs as JSON.
- A move sends `by`. A resize or a rotation sends `to`. When more than 20 objects are resized, they
  show at their new place on release.
- The server takes only a JSON object of at most 4,096 bytes and does not look inside it. It closes
  the socket with 4400 for anything else, so a client leaves out `drag` or `sel` before it sends a
  state that is too large.
- The name and the role of a person come only from the envelope of the server, never from the state.
- A reader checks the form of each part and leaves out a part that does not hold.

The document itself gets one write, at the end of a drag.

## Writing rules

- **W1.** Make structure in its own transaction, outside the undo manager's tracked origins, complete
  and with `deleted: true`. Then delete that key in a tracked transaction. The undo of that only hides
  the thing again. Two things are made complete in an untracked transaction and have no `deleted`: a
  cell, because an empty one reads like none, and an `images` entry, because an unused one shows
  nothing.
- **W2.** Delete a page, element, row or column by setting `deleted`. Never delete a shared type.
- **W3.** A new `body` or `notes` starts with one empty `paragraph`, made in the same transaction, so
  an editor that opens it writes nothing.
- **W4.** Use one undo manager for the whole deck: the roots, and the origin of the text binding.
  An undo or redo never leaves a required key absent. Where someone else's value lies between yours
  and the one before it, `Y.UndoManager` deletes yours and writes nothing back, so give it a
  `deleteFilter` that refuses the values of required keys, `frame` and `image` of an element without
  `ph` among them. Your value then stays. The server refuses such an update and fills nothing in: a
  value of its own would move the thing for everybody.
- **W5.** A new position lies between its neighbours'. Choose it at random among the shortest that
  leave at least 1,000 choices; at an open end stay within 1,000 steps of the last one. Several new
  things take evenly spread positions in one random part of the gap. Never write a new position for
  a thing the person did not move, except to make room: among things with equal positions, or where
  no position of 256 characters is left. Then move as few as make room.
- **W6.** A new row or column brings a cell for every crossing with a row or column that is not
  deleted. Make a missing cell only when a person types into it or formats it, by W1 and before
  that. Where several cells share a crossing, a format or merge is set on the one with the lowest
  key, and clearing it deletes that key from all of them. Typing goes into the body the person is
  in.
- **W7.** During a drag, resize or turn send the frames through AWARENESS and write `frame`, `rot`
  and `flip` once at the end. On an element with `ph` that has no `frame` yet write all three, or
  leave `rot` or `flip` out when it is 0 or none.
- **W8.** Register a picture on the asset before writing its `images` entry. After a long time offline
  register it again before sending the queued updates.
- **W9.** No transaction is above 512 KiB. A client that was offline sends its updates one by one,
  never merged.
- **W10.** `start` stands on every paragraph of a list that does not begin at 1, as `list` and
  `numbering` do. A paragraph made by a line break inside a list takes all attributes of the one
  before it.
- **W11.** An action that changes many separate places, such as a fill on every cell of a large
  table or a replace-all, goes in transactions of at most 500 places each. Close the undo manager's
  capture after each, so that its undo keeps to that too. The UI may undo them as one step.

## Reading rules

- **R1.** A reader skips what it does not know and never fails. A plain value is read as a whole:
  when its rule refuses it, an unknown key inside it included, the key that holds it reads as
  absent. For `levels` that is the whole list.
- **R2.** A slide whose `parent` is missing, deleted or no layout takes the first layout of the first
  master, and that master alone when it has none. A layout whose `parent` is missing, deleted or no master takes the first master. All other
  rules mean these parents when they say layout and master. "First" is by `pos`, then id, among those
  not deleted, else among all.
- **R3.** Drawing order: the master's elements, the layout's, the slide's, each by `pos` then id.
  Elements with `ph` of a layout or master are never drawn on a slide. `hideParent` on the slide
  leaves out both, `hideParent` on the layout leaves out the master's.
- **R4.** The counterpart of a placeholder on its layout is the first of: same index and same
  family; same role; same family. Its counterpart on the master is the first of the family of the
  layout's counterpart, or of its own family when the layout has none. "First" is by `pos`, then id.
  Both look through the placeholders that are not deleted; a deleted one is tried only when none of
  those fits at any of the three steps. A placeholder takes a key it lacks from the layout's
  counterpart, else from the master's, as far as its kind has it: `fill`, `stroke`, `inset`,
  `vAlign` and `fit` each alone. `frame`, `rot` and `flip` go together: all three come from the
  first of the element, the layout's counterpart and the master's that has a `frame`, and one that
  is absent there is absent. `geom` and `adjust` go together in the same way, from the first that
  has a `geom`. When none has the `frame` or the `geom`, the element's own `rot` and `flip`, or
  `adjust`, hold. No other key is inherited here; `levels` are read by R5. Families: title (`title`,
  `centerTitle`), body (`body`, `subtitle`, `object`), and each other role alone. Without any
  `frame` it reads as `[w / 4, h / 4, w / 2, h / 2]` of the slide's size, rounded down.
- **R5.** A text property comes from the mark; else the paragraph's attribute; else `levels` of the
  element, its layout counterpart, its master counterpart, each at the paragraph's level; else the
  master's `titleStyle` (title family), `bodyStyle` (body family) or `otherStyle`; else 1800,
  `+minor`, `tx1`, left, no list, numbering `1.`, bullet `•`, line spacing 100,000, all other values
  0 or off. A missing level in a list of level styles takes the last one before it. In a table, with
  or without `ph`, there are no counterparts: `otherStyle`, else those last values. In `notes` there
  are no level styles at all, and the size is 1200.
- **R6.** A theme colour name goes through one `colorMap` for everything that is shown on a slide,
  what comes from the layout and the master too: that of the slide, else its layout's, else its
  master's, name by name. A layout or master shown alone starts at itself. Without one `bg1` to
  `lt1`, `tx1` to `dk1`, `bg2` to `lt2`, `tx2` to `dk2`, others to themselves; then through
  `colors`. Then in this order: `tint` (each linear RGB part becomes part * tint + 1 - tint),
  `shade` (linear part * shade), `mod` and `off` (HSL lightness of the sRGB parts, times mod plus
  off, held in 0 to 1), `alpha`. Linear means the sRGB transfer function of IEC 61966-2-1: at or
  below 0.04045 the part / 12.92, else ((part + 0.055) / 1.055) ^ 2.4, and back. Work in 64-bit
  floats and round once, at the end, to the nearest of 0 to 255, a half upwards. A master without
  usable `colors` or `fonts` gives a theme name no colour, and `+major` and `+minor` no font. Notes
  take no `colorMap`: a name goes through the standard map and then the `colors` of the slide's
  master.
- **R7.** Several cells at one crossing: each of `fill`, the borders, `spanTo`, `vAlign` and `inset`
  comes from the lowest key that has it; the bodies stand one below the other in key order, leaving
  out empty ones after the first. No cell reads as an empty one. A body is empty when it has at most
  one paragraph and nothing in it; a hard break or a slide number is something. Each body stays one
  of its own, so its lists begin again.
- **R8.** A merge runs from its cell to `spanTo`. A cell in a deleted row or column is not shown and
  its merge does not count. An end that is deleted moves to the nearest one not deleted towards the
  start; an end that is unknown or before the start means no merge. Merges are taken by row, then
  column, of their cell; one that would cover a cell of an earlier one is left out. Covered cells
  are not shown and keep their content.
- **R9.** A group with one element not deleted is no group. An `image` or fill that names no entry is
  drawn as an empty box. A link to a page that is deleted or is not a slide does nothing. A shape
  name that a reader cannot draw is drawn as `rect` and kept.
- **R10.** The number of a paragraph whose `list` is `number`: `start`, or 1, when it begins a list;
  else one more than the paragraph before it on the same level of the same body. It begins a list
  when, going back over paragraphs of deeper levels, the next one is of a lower level, is no
  `number`, has another `numbering` or another `start` (absent is 1), or is not there. After z and Z
  come aa, bb and AA, BB, then three letters, and so on. Above 3,999 letters and Roman numbers are
  written as digits.
- **R11.** A crop: the frame shows the part of the picture from `left` to 100,000 - `right` and from
  `top` to 100,000 - `bottom`, stretched to fill it. A negative side lies outside the picture and is
  empty.
- **R12.** What an absent key reads as, after R4: no `fill`, no `stroke`, `rot` 0, no `flip`,
  `vAlign` `top`, `inset` `[91440, 45720, 91440, 45720]` (a cell too), `fit` `none`, `ends`
  `["none", "none"]`, `adjust` the standard's values for the shape, `alpha` 100,000, `mode`
  `stretch`, `ms` 500, no `dash` a solid line, no `transition` none. `bg` comes from the slide, its
  layout, its master, else a solid `bg1`. A line of width 0 is drawn as thin as the screen can.
- **R13.** A `slideNumber` shows the place of its slide, counted from 1, among the slides that are
  not deleted, by `pos` then id. Hidden slides count. On a layout or master shown alone it shows
  `#`.

## Search text

The text a deck is found by takes the slides in reading order, hidden ones too, deleted ones not. Of
each slide come first its own title placeholders (the title family), then its other elements in
drawing order, a table cell by cell by row and then column without the covered ones, and then its
notes. Each paragraph is a line, an empty one none, and a `hardBreak` breaks the line. Slide numbers,
names, `alt` texts and what a layout or master draws are left out. It is cut at 1 MiB, at a
character.
