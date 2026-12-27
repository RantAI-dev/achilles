//! Every limit of a sheet document (docs/sheets.md). Reaching a limit exactly is allowed, and a
//! limit refuses only an update that adds to what it counts.

/// The largest single update, in bytes (the store's cap).
pub const MAX_UPDATE_BYTES: usize = 1_048_576;
/// The largest merged document, in bytes.
pub const MAX_DOCUMENT_BYTES: usize = 16_777_216;
/// The most Yjs blocks a document may hold.
pub const MAX_BLOCKS: usize = 500_000;
/// Estimated blocks that must pass before the document is recounted again.
pub const BLOCK_RECOUNT_INTERVAL: usize = 30_000;

/// Live entries of `cells` in the workbook.
pub const MAX_CELLS: usize = 250_000;
/// Live entries of `cellStyles` in the workbook.
pub const MAX_CELL_STYLES: usize = 250_000;
/// Live entries of `rowProps` and `colProps` together in the workbook.
pub const MAX_PROPS: usize = 250_000;
/// Axis ids in the workbook, live and deleted.
pub const MAX_AXIS_IDS: usize = 500_000;
/// Ids in `deletedRows` and `deletedCols` in the workbook.
pub const MAX_DELETED_IDS: usize = 500_000;
/// Merges in the workbook.
pub const MAX_MERGES: usize = 10_000;
/// Entries of `styles`.
pub const MAX_STYLES: usize = 4_000;
/// Entries of `names`.
pub const MAX_NAMES: usize = 2_000;
/// Rows of one sheet.
pub const MAX_SHEET_ROWS: usize = 200_000;
/// Columns of one sheet.
pub const MAX_SHEET_COLS: usize = 16_384;
/// Items of `order`.
pub const MAX_ORDER: usize = 200;
/// Entries of `sheets` (a sheet once made stays).
pub const MAX_SHEETS: usize = 1_000;

/// Live items of one batch.
pub const MAX_BATCH_ITEMS: usize = 8_192;
/// Levels of batches nested inside a batch, in `rows` and `cols` only.
pub const MAX_NESTED_BATCH_LEVELS: usize = 32;

/// Characters of an id.
pub const MAX_ID_LEN: usize = 16;
/// UTF-16 units of a cell text (the text after a leading `'`).
pub const MAX_TEXT_UTF16: usize = 32_767;
/// UTF-16 units of a formula.
pub const MAX_FORMULA_UTF16: usize = 8_192;
/// Nesting of `(` and `{` outside strings.
pub const MAX_FORMULA_DEPTH: usize = 64;
/// UTF-16 units of a sheet name.
pub const MAX_SHEET_NAME_UTF16: usize = 31;
/// Characters of a defined name.
pub const MAX_NAME_LEN: usize = 255;
/// Bytes of a key of `names`, the longest map key the server takes.
pub const MAX_NAME_KEY_BYTES: usize = 1_024;
/// Characters of `settings.locale` and `settings.timeZone`.
pub const MAX_SETTING_LEN: usize = 64;
/// Frozen rows or columns.
pub const MAX_FROZEN: u32 = 1_000;
/// Height of a row or width of a column, in pixels.
pub const MAX_SIZE_PX: f64 = 2_500.0;
/// The smallest and largest font size of a style.
pub const MIN_FONT_SIZE: f64 = 1.0;
pub const MAX_FONT_SIZE: f64 = 409.0;
/// Characters of a number format.
pub const MAX_NUM_FMT_LEN: usize = 255;
/// Characters of a font name.
pub const MAX_FONT_LEN: usize = 64;

/// Conditions of one filter.
pub const MAX_FILTER_CONDITIONS: usize = 256;
/// Texts of one filter, those of its lists and of its `if` together.
pub const MAX_FILTER_TEXTS: usize = 5_000;
/// UTF-16 units of those texts together.
pub const MAX_FILTER_TEXTS_UTF16: usize = 131_072;
/// UTF-16 units of one text of a filter, and of a cell text that a filter compares.
pub const MAX_FILTER_TEXT_UTF16: usize = 255;
/// The last day a filter names, as the serial number of a date.
pub const MAX_DATE_SERIAL: u32 = 2_958_465;

/// Cells the merges of one sheet may cover.
pub const MAX_MERGED_CELLS: u64 = 1_000_000;
/// Cells one array formula may cover.
pub const MAX_ARRAY_CELLS: u64 = 10_000;
/// Cells the array formulas of the workbook may cover together.
pub const MAX_WORKBOOK_ARRAY_CELLS: u64 = 250_000;

/// The largest `#n` of a row.
pub const MAX_REF_ROW: u32 = 1_048_576;
/// The largest `#n` of a column.
pub const MAX_REF_COL: u32 = 16_384;

/// The searchable text is cut at this many bytes, on a character boundary.
pub const MAX_SEARCH_TEXT_BYTES: usize = 1 << 20;

/// Writing rules for a client (docs/sheets.md). The server does not enforce these.
pub const WRITE_BATCH_ENTRIES: usize = 256;
pub const WRITE_BATCH_IDS: usize = 1_000;
pub const WRITE_INSERT_IN_PLACE: usize = 256;
pub const WRITE_SPLIT_BATCH_IDS: usize = 4_096;
pub const WRITE_MAX_TRANSACTION_BYTES: usize = 512 * 1024;
