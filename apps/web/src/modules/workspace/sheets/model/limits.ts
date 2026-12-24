// The limits of docs/sheets.md and of its writing rules. Reaching a limit exactly is allowed.

export const MAX_CELLS = 250_000;
export const MAX_CELL_STYLES = 250_000;
export const MAX_PROPS = 250_000;
export const MAX_AXIS_IDS = 500_000;
export const MAX_DELETED_IDS = 500_000;
export const MAX_MERGES = 10_000;
export const MAX_STYLES = 4_000;
export const MAX_NAMES = 2_000;
/** UTF-8 bytes of a key of `names`. */
export const MAX_NAME_KEY_BYTES = 1_024;
export const MAX_SHEET_ROWS = 200_000;
export const MAX_SHEET_COLS = 16_384;
export const MAX_ORDER = 200;
export const MAX_SHEETS = 1_000;
export const MAX_MERGED_CELLS = 1_000_000;
/** One filter: its conditions, the texts of its lists and of its `if` together, and their units. */
export const MAX_FILTER_CONDITIONS = 256;
export const MAX_FILTER_TEXTS = 5_000;
export const MAX_FILTER_TEXTS_UTF16 = 131_072;
export const MAX_FILTER_TEXT_UTF16 = 255;
/** Live items of one batch, the batches nested in it among them. */
export const MAX_BATCH_ITEMS = 8_192;

export const MAX_TEXT_UTF16 = 32_767;
export const MAX_FORMULA_UTF16 = 8_192;
export const MAX_FORMULA_DEPTH = 64;
export const MAX_SHEET_NAME_UTF16 = 31;
export const MAX_FROZEN = 1_000;
export const MAX_SIZE_PX = 2_500;
export const MIN_FONT_SIZE = 1;
export const MAX_FONT_SIZE = 409;
export const MAX_NUM_FMT_LEN = 255;
export const MAX_FONT_LEN = 64;

/** The largest `#n` of a row and of a column in a reference. */
export const MAX_REF_ROW = 1_048_576;
export const MAX_REF_COL = 16_384;

// Writing rules W1, W4 and W5.
export const BATCH_ENTRIES = 256;
export const BATCH_IDS = 1_000;
export const INSERT_IN_PLACE = 256;
export const MAX_BATCH_LEVELS = 32;
/** A batch takes no new entry once it holds this many items, deleted ones included: W4 allows 2,000. */
export const BATCH_ITEMS_WITH_DELETED = 1_200;
/** New blocks and deleted items of one transaction, and of its undo: W4 allows 500. */
export const TRANSACTION_ITEMS = 400;
/** W4: the most items of a list a transaction writes to, deleted ones and its own included. */
export const LIST_ITEMS = 2_000;
/** W4 allows 512 KiB; one value can be some 100 KiB, so this stays well below. */
export const TRANSACTION_BYTES = 150_000;
