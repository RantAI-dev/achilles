# Sheets

The contract of a Sheet document for a client. A Sheet is a Yjs document on the same routes and
socket as a Doc ([realtime.md](realtime.md)). The server checks every update against this page and
never calculates a formula in the live room.

## The first content

The first content of a Sheet is the seed, `crates/achilles-sheets/tests/fixtures/sheet-seed.v1.bin`:
one update made by client id 1, holding one sheet of 1,000 rows and 26 columns. An empty document
reads as the seed. A client that opens an empty Sheet sends exactly these bytes, as their own frame,
before its first edit. Two clients that do it at once send the same items, so the second is a no-op.

The server refuses any other first content, and refuses new blocks of client id 1 after that. Never
use client id 1 for your own edits. Client id 2 writes the content of an import: never use it
either.

A Sheet made by an [import](#import) is not empty. It takes no seed.

## Schema

"Any" is one plain value. No Any holds a buffer or a BigInt.

An **id** is 1 to 16 characters of `[A-Za-z0-9_-]`. The seed and the server's import write ids of at
most 5 characters. A client makes ids of 8 to 16 characters, random or from its client id, so the two
never meet. The server checks the shape only.

A **batched list** is an Array whose items are Arrays (batches). The list reads as its batches joined
in order. In `rows` and `cols` only, a batch may also hold batches among its ids, at most 32 levels
deep, and they read in place.

- An **id list** is a batched list of id strings.
- An **entry list** is a batched list of `[key, value]` pairs, each a two-element Any array.

These are all the roots:

| Root | Type | Value |
|---|---|---|
| `order` | Array | sheet ids in tab order |
| `sheets` | Map | sheet id to sheet Map |
| `styles` | Map | style id to style |
| `names` | Map | `name` or `sheetId/name` to a formula |
| `settings` | Map | `locale`, `timeZone`, each 1 to 64 characters of `[A-Za-z0-9_+/-]` |

A defined name is 1 to 255 characters: a letter, `_` or `\`, then letters, digits, `.` and `_`.
Its key, with the sheet id, is at most 1,024 bytes of UTF-8.

A sheet Map has these keys and no other. The nine nested types (the id lists, the entry lists and
`merges`) are all made in the update that makes the sheet. The other keys may be missing.

| Key | Type | Value |
|---|---|---|
| `name` | Any | 1 to 31 UTF-16 units, none of `` []:*?/\` `` and no control character, no `'` at either end |
| `state` | Any | `visible` or `hidden` |
| `color` | Any | `#RRGGBB` |
| `frozenRows`, `frozenCols` | Any | integer, 0 to 1,000 |
| `rows`, `cols` | id list | the axis, live and deleted ids |
| `deletedRows`, `deletedCols` | id list | the ids that are deleted |
| `rowProps`, `colProps` | entry list | row or column id to a map with any of `size` (above 0, at most 2,500 px), `hidden` (only `true`), `style` (style id) |
| `cells` | entry list | `rowId:colId` to cell content |
| `cellStyles` | entry list | `rowId:colId` to a style id |
| `merges` | Map | `rowId:colId` of the first corner to `rowId:colId` of the last corner |
| `filter` | Any | the [filter](#filter) of the sheet; a sheet without one has no such key |

### Cell content

One of a finite number, a boolean, a string, or an array formula `{"f": formula, "to": "rowId:colId"}`
with exactly those two keys.

- A string that starts with `=` is a formula.
- A string that starts with `'` is the literal text after the `'`.
- Any other string is literal text.
- An empty string is refused. A cleared cell has no entry.
- An error constant is the formula `=#N/A`.
- A number with no `numFmt`, or `General` in any case, shows with at most 11 significant digits, or
  as many as its whole part has when it is below 1e15 and that is more; a CSV export writes it with
  up to 15.

Text is at most 32,767 UTF-16 units and a formula at most 8,192.

### Formulas

A formula starts with `=`. Outside `"..."` strings, a backtick opens a reference token that ends at
the next backtick. The token holds ids, so nobody rewrites a formula when rows move or a sheet is
renamed.

- A cell is `[sheet!]R,C`, a range `[sheet!]R,C:R,C`, whole columns `[sheet!],C:,C` and whole rows
  `[sheet!]R,:R,`.
- `R` is `[$](rowId|#n)` and `C` is `[$](colId|#n)`. `#n` is a fixed 1-based position for a reference
  past the end of the axis, without leading zeros: 1 to 1,048,576 for a row, 1 to 16,384 for a column.
- A token without a sheet means the formula's own sheet. A workbook-wide name has none, so such a
  token there reads as `#REF!`.
- Write a reference to an unknown sheet as `#REF!`.

`(` and `{` nest at most 64 deep outside strings and never close more than they opened. The only
control characters are newline and tab. The server checks this form and nothing else: a formula the
calculator cannot parse is stored and shows an error.

For example, `` =SUM(`r1,c1:r9,c1`)*2 `` doubles the sum of nine rows of one column.

### Styles

A style is an Any map with any of:

- `numFmt` (1 to 255 characters) and `font` (1 to 64 characters);
- `bold`, `italic`, `underline`, `strike`, `wrap` (only `true`: to turn one off, leave the key out, as
  for `hidden` of a row or column);
- `size` (1 to 409);
- `color`, `fill` (`#RRGGBB`);
- `align` (`left`, `center`, `right`, `justify`) and `vAlign` (`top`, `middle`, `bottom`);
- `border`, a map with any of `top`, `right`, `bottom`, `left`, each `{"style": ..., "color"?: "#RRGGBB"}`
  where `style` is `thin`, `medium`, `thick`, `double`, `dotted` or `dashed`.

The empty map is the plain style. It is how a cell undoes the style of its row or column.

### Filter

A sheet has at most one filter, and everyone in the document sees the same one. It is one value: a
client writes the whole of it at each change, so of two people who change it at once one wins. A
client writes it only when the server announces the capability `sheets.filter`: an older server
refuses the key, and every edit of a document that holds it or once held it. The value is a map with
these keys and no other:

- `top`, a row id: the header row. It always shows.
- `left` and `right`, column ids: the first and the last column.
- `bottom`, a row id: the last row. Without it the filter runs to the last row of the sheet, also
  when rows come later.
- `cols`, a map of at most 256 entries from a column id to the condition of that column. It may be
  empty: the header then shows its filter buttons and no row is hidden.

A condition is a map with `hide` or `show` (never both), `if`, or one of the two and `if`:

- `hide` is a list of the texts whose rows are hidden. A text it does not name shows.
- `show` is a list of the only texts whose rows show.
- The empty text is allowed in both. It stands for the blank cells.
- `if` is a map with `is` and the operands that it takes:

| `is` | Operands | A cell matches when |
|---|---|---|
| `empty`, `notEmpty` | none | its text is empty, or is not |
| `contains`, `notContains`, `startsWith`, `endsWith`, `textIs` | `value`, a text of 1 to 255 UTF-16 units | its text does so, both in lower case as in R8 |
| `eq`, `ne`, `gt`, `ge`, `lt`, `le` | `value`, a finite number | its number compares so |
| `between`, `notBetween` | `value` and `to`, finite numbers | its number lies from the one to the other, both included, or does not |
| `dateIs`, `dateBefore`, `dateAfter` | `value`, a whole number from 0 to 2,958,465, the serial number of a day | its number falls on that day, before it, or after it |

The text of a cell is the text it shows, with its number format and the locale of the workbook. A cell
without content, or under a merge, has the empty text. Texts of `hide` and `show` are compared as they
are, with upper and lower case apart. A cell text longer than 255 UTF-16 units is compared by its
first 255, and that cut never splits a character. A cell that holds no number matches `ne` and
`notBetween` and no other operator on a number or a date.

A list has no text twice, and each text is at most 255 UTF-16 units. One filter holds at most 5,000
texts of at most 131,072 UTF-16 units together, the texts of its lists and of its `if` both counted.
A client writes the shorter of the two lists.

A row between the header and the last row shows when it passes the condition of every column. The
filter hides rows in the view only. It writes no `hidden` in `rowProps`, and a row hidden there stays
hidden. A client works the rows out when it opens the sheet, when the filter changes and when a
person asks for it. An edit alone neither hides nor shows a row, so a row does not vanish under the
person who types in it.

The lists hold shown texts, so another number format or another locale changes what they match, and a
`show` list may then hide every row. A client makes it plain that a filter is on, and lets a person
clear it in one action.

The cases in `crates/achilles-sheet-codec/tests/fixtures/filter-cases.json` fix what matches: a text, a
number or none, a condition and the answer. Every implementation passes them.

## Writing rules

The server does not enforce these. A client that breaks one loses other people's edits or its own
undo.

- **W1.** To set a key of an entry list, delete every entry of the key you see and append one to the
  last batch, in one transaction. To clear the key, only delete. When the last batch holds 256
  entries, start a new one.
- **W2.** Create structure (a sheet with its nine nested types, or a batch) in its own transaction,
  outside the undo manager's tracked origins, and fill it in the next, tracked one. For a new sheet the
  tracked part is the insert of its id in `order`.
- **W3.** Never delete structure, also when it is empty, because someone offline may be writing to it.
  An empty batch costs about 10 bytes. To delete a sheet, take its id out of `order` and delete the
  entries of its lists, its ids, its merges and its filter in the same tracked action.
- **W4.** No transaction writes more than 512 KiB. Split a larger paste, in row order, and close the
  undo manager's capture after each part. The UI may undo the parts as one step. A client that was
  offline sends its own updates one by one, in order, never one merged difference.
  A transaction that keeps to the following is always within the cost limit below:
  - the new blocks and the items it deletes number at most 500 together, where a run of values
    pushed or inserted at one place is one block, and so is one map key set;
  - each list or map key it writes to holds at most 2,000 items, deleted ones and its own included;
  - a map key never written before does not count towards the 500, and there are at most 4,000 of
    them.

  The undo of such a transaction is within the limit too. Split a larger change: deleting many rows
  or columns takes more than one transaction.
- **W5.** To insert up to 256 rows or columns, put the ids in the batch that holds the neighbour. For
  more, or when that batch holds 4,096 ids, insert new batches of at most 1,000 ids at that place in
  it.
- **W6.** Do not clean up rows that are deleted or cells that are hidden. Another person's undo or
  offline work may need them.

Undoing your own write brings back the value before it, also when someone else cleared the cell in
between, as with a `Y.Map`. When someone else wrote a newer value, that one stays.

## Reading rules

The server (`achilles_sheets::project`) and every client read the same document the same way.

- **R1.** An id list, or `order`, that holds an id twice reads as if only the first one were there. In
  an entry list the last entry of a key wins.
- **R2.** A sheet id in `order` without an entry in `sheets` is skipped. An entry of `sheets` that is
  not in `order` is not part of the workbook, and neither is a defined name of such a sheet. A
  missing sheet name reads as `Sheet`.
- **R3.** A row is live when its id is in the axis and not in `deletedRows`. The live rows, counted
  from 1, are the A1 row numbers. Columns alike.
- **R4.** A cell, style, prop or merge key whose row or column is not live is not part of the grid.
- **R5.** A reference to a cell whose id is not live is `#REF!`. In a range, each axis on its own:
  give both ends their position in the axis list, deleted ids included. `#n` has the position of the
  n-th live id, or list length + (n - live count) when n is past the live ids. The smaller end moves
  forward to the next live id and the larger back to the previous one. A position past the list stays.
  If they cross, or an end's id is not in the list, the range is `#REF!`. A reference into a sheet
  outside the workbook is `#REF!`.
- **R6.** A merge whose first corner is not live is dropped. Its last corner shrinks as in R5. A merge
  whose last corner is before its first, or that covers one cell, is dropped. The rest are taken in
  order of first row, then first column. One that overlaps a merge already taken, or that would bring
  the cells covered in the sheet above 1,000,000, is dropped. A cell under a merge, other than its
  first, is not part of the grid: its entry stays stored and shows again after an unmerge. Its style
  stays part of the workbook.
- **R7.** A style id that is not in `styles` reads as no style. The props of a row or column with no
  field set are left out.
- **R8.** Sheet names are made unique in tab order. Two names are equal when Rust's
  `str::to_lowercase` gives the same text for both. A name that equals an earlier one gets ` (2)`,
  ` (3)` and so on, cut to stay within 31 units, and a cut never splits a character. A web client
  takes the names from the codec as WebAssembly instead of repeating this. The stored names do not
  change.
- **R9.** The `to` of an array formula shrinks as in R5. Arrays are taken in row-major order of their
  anchors. An array is its anchor cell only when `to` is before the anchor, when it covers more than
  10,000 cells or would bring the arrays of the workbook above 250,000 cells, when its area holds
  another cell with an entry, or when it overlaps a merge or an array already taken. An array whose
  `to` is its own cell counts as one of the 250,000 cells. One that reads as its anchor only for a
  reason above counts none.
- **R10.** A filter whose header row is not live, or whose `bottom` is before its header row, is
  dropped. `left` with `right`, and `bottom`, shrink as in R5. When the columns cross, the filter is
  dropped. A condition of a column that is not live, or that lies outside the columns of the filter,
  is left out.

The searchable text of a Sheet is, per sheet in tab order, its name, then the literal texts and
numbers of the grid in row then column order, with a tab between cells of a row and a newline between
rows. Formulas and booleans are left out, and so is a row that holds nothing else. It is cut at 1 MiB.

## Limits

Reaching a limit exactly is allowed. A limit refuses only an update that adds to what it counts, so a
client can always delete its way back under one.

| What | Limit |
|---|---|
| One update | 1,048,576 bytes |
| The document | 16,777,216 bytes |
| Yjs blocks in the document | 500,000 |
| Live entries of `cells`, of `cellStyles`, and of `rowProps` with `colProps`, each over the workbook | 250,000 |
| Axis ids in the workbook, live and deleted | 500,000 |
| Deleted ids in the workbook | 500,000 |
| Merges in the workbook | 10,000 |
| Entries of `styles` | 4,000 |
| Entries of `names` | 2,000 |
| Rows of one sheet | 200,000 |
| Columns of one sheet | 16,384 |
| Conditions of one filter | 256 |
| Texts of one filter | 5,000 |
| Items of `order` | 200 |
| Entries of `sheets` (a sheet once made stays) | 1,000 |
| Live items of one batch | 8,192 |

The server counts the cost of an update before it applies it. The cost grows with the new blocks,
the items deleted and the number of blocks in the document. What the document already has, in an
update sent again, costs nothing. A transaction that follows W4 is within the limit.

The server counts blocks as an estimate and recounts when the estimate passes the limit, so a
document near it may be refused a little early.

## What closes the socket

The server answers a refused update with close `4400`, or with `4413` when it is over the cost limit,
after an `ERROR` frame. Do what [realtime.md](realtime.md) says for each, and never send that update
again: the third of them within five minutes refuses your joins to that Sheet for five minutes, with
`4429`.

The server refuses:

- a root, key or value this page does not allow, including any XML, text or formatting content;
- another first content than the seed, and new blocks of client id 1;
- an update that deletes structure (a sheet Map, one of its nested types or a batch), or writes inside
  a deleted type;
- a new sheet without its nine nested types in the same update;
- an update that takes the document past a limit, other than the two sizes in bytes;
- an update with a gap in your clocks, or with another user's client id.

An update larger than 1,048,576 bytes, one that takes the document past 16,777,216 bytes and a frame
longer than `ACHILLES_CRDT_MAX_FRAME_BYTES` close with `1009` and without an `ERROR` frame. The other
close codes are those of every document socket ([realtime.md](realtime.md)).

## Import

An import of the format `csv` (`POST /v1/office/imports`, a file of at most 10 MiB) makes a new
Sheet with one sheet, `Sheet1`, of at least 1,000 rows and 26 columns. The server writes its content
with client id 2. Sheets are a closed kind, so the server offers no format: a start answers `400`
on `/format`, and `office.import` is not announced.

- **Encodings.** A file that starts with a UTF-16 byte order mark is UTF-16, and one that does not
  decode as that fails the job with `invalid_request`. The rest is read as UTF-8, or as
  Windows-1252 when it is not UTF-8. A file that decodes and holds a NUL character is refused in
  every encoding with `unsupported_media_type`, which refuses UTF-32 too; UTF-16 that does not
  decode answers `invalid_request` first. Other control characters are kept as they are.
- **Separator.** Tab, semicolon or comma: the one that splits the most of the first 100 records into
  the same number of fields. A tie goes to the first in that order, and a file none of them splits
  has one column.
- **Rows.** An empty line stays an empty row.
- **Quotes.** A field in quotes is read by the same rules as one without, so `"12"` is a number.
- **Numbers.** A field written as a JSON number with at most 15 digits, not counting the zeros in
  front, is a number, such as `-1250.5` or `2e3`. `TRUE` and `FALSE` are booleans. Everything else
  is text, so `007`, `+5`, `1,250`, `$5` and a number with a space around it stay as written. So
  does a number a double cannot hold, such as `1e400`, and one below the smallest normal double,
  such as `5E-324`.
- **Formulas.** None. A text that starts with `=` or `'` is stored with a leading `'`.
- **Limits.** More than 200,000 rows, 16,384 columns or 250,000 filled cells, a text of more than
  32,767 UTF-16 code units, or a document of more than 16,777,216 bytes fails the job with
  `payload_too_large`.

An import of the format `xlsx` (at most 50 MiB) keeps each sheet with its cells, formulas, number
formats and styles, row and column sizes, hidden rows, columns and sheets, merges, frozen panes, tab
colour and defined names. What a document does not hold is left out and counted in the job's
`dropped`, pictures among it, under `images`. A sheet ends at its last content or merge, never at
a format.

- **Refused.** A file with macros, an encrypted one, the old binary format and another Office file
  under the name of a workbook fail with `unsupported_media_type`. A damaged one, one with NUL in a
  cell or with XML the guard refuses fails with `invalid_request`. So do XML nested past its depth,
  a cell or row outside a sheet, a row or cell given twice, a cell outside its row and a tab that
  leads to no part.
- **Formulas.** A document stores a formula as the file has it, and nothing is calculated. One it
  cannot hold becomes its cached value, counted per cell under `formulas`: a data table, a link to
  another file, a range over several sheets, a union or an intersection of ranges, a function nobody
  defines, a name that is not one cell or range with its rows and columns fixed, a table named
  without a column, a table in a formula that several cells share (in the cells after the first), a
  `LET` or `LAMBDA` name that is also a defined name, one whose `@` cannot be written with proof,
  and every formula of a sheet with `!` in its name. The cells such an array formula filled keep
  their values.
- **Values.** A value that is none of its cell's type, such as a number too large for a double, is
  text, and so is an error value the reader has no name for. An error value is the formula that
  gives it.
- **Looks.** A pattern fill keeps only its background colour, one without a pattern type has no
  colour, a font size is rounded to a whole point, and raised or lowered text becomes plain. A
  plain cell in a row or column with a style gets the empty style.
- **Merges.** A cell under a merged area keeps its content, hidden until the area is unmerged.
  Until then a formula does not see it (rule R6), so its result can differ from the file's.
- **Dates.** In a workbook that counts from 1904, the dates of cells move to the usual count.
  Lengths of time and dates written inside a formula do not.
- **Names.** A defined name keeps the text of the file. One a document cannot hold, such as a name
  of two areas, is left out and counted under `definedNames`. A sheet name a document refuses is
  changed and kept unique. If every sheet would be hidden, the first is shown.
- **Limits.** As for `csv`, and at most 2,000 entries in the file, 200 MiB decompressed, 100
  times the file's size and 2,000,000 cells, those with nothing but a format included. A sheet or
  table name has at most 255 characters, over which the job fails with `payload_too_large`. The
  events and elements of an XML part have limits like the others, and so have the names formulas
  look up: a formula past that limit becomes its cached value. The formula
  texts of a file and the columns of its tables have limits too.

## Export

`POST /v1/sheets/{assetId}/exports` with `{ "format": "csv", "sheetId": "s1" }` makes a file from
the sheet as it is stored, for anyone who may view it. The answer is `201` with `id`, `format`,
`filename` (`<title> - <sheet name>.csv`), `url` and `urlExpiresAt`. The URL downloads the file
for 300 seconds. `xlsx` is not offered yet and answers `400` on `/format`; it takes no `sheetId`,
as it will hold every sheet. The server announces the capability `sheets.export` when it has
object storage and can run its own program for the export.

The CSV holds the text each cell shows, with formulas calculated, in UTF-8 with CRLF line ends.
A number without a format of its own is the exception: the file has up to 15 significant digits of
it, with a decimal point in every locale, where the cell may show fewer. A number closer to zero
than 0.000001, or of 1e15 and more, has an exponent, as `1E-7`. The file runs to the last row and
column with a value, hidden ones included. A text that starts with `=` is written as it is, so a
spreadsheet program that opens the file reads it as a formula.

| Status | Why |
|---|---|
| `400` | The body is wrong, or the document has no sheet with that id |
| `401` | No live session |
| `403` | The request's origin is not allowed, or you were deactivated |
| `404` | No view access, or the asset is missing, foreign, trashed or no Sheet |
| `413` | The CSV is over 50 MiB, or the sheet takes too much time or memory to calculate |
| `415` | The body is not JSON |
| `429` | You have another export running, as one runs at a time for each person over all formats. Or you reached the limit of exports for each person in a time window. Wait for `Retry-After` |
| `503` | The server is busy or has no object storage. Wait for `Retry-After` |
