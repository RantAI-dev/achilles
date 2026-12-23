//! Every number of a Slides document (docs/slides.md). Reaching a limit exactly is allowed, and a
//! limit refuses only an update that adds to what it counts.

/// The largest single update, in bytes (the store's cap).
pub const MAX_UPDATE_BYTES: usize = 1_048_576;
/// The largest merged document, in bytes.
pub const MAX_DOCUMENT_BYTES: usize = 16_777_216;
/// The most Yjs blocks a document may hold.
pub const MAX_BLOCKS: usize = 300_000;

/// Slides that are not deleted.
pub const MAX_LIVE_SLIDES: usize = 500;
/// Pages stored.
pub const MAX_PAGES: usize = 2_000;
/// Masters stored.
pub const MAX_MASTERS: usize = 20;
/// Layouts stored.
pub const MAX_LAYOUTS: usize = 200;
/// Elements of one page that are not deleted.
pub const MAX_LIVE_PAGE_ELEMENTS: usize = 500;
/// Elements stored.
pub const MAX_ELEMENTS: usize = 20_000;
/// Rows of one table that are not deleted.
pub const MAX_LIVE_ROWS: usize = 75;
/// Columns of one table that are not deleted.
pub const MAX_LIVE_COLS: usize = 75;
/// Rows stored in one table.
pub const MAX_ROWS: usize = 300;
/// Columns stored in one table.
pub const MAX_COLS: usize = 300;
/// Cells stored in one table.
pub const MAX_TABLE_CELLS: usize = 10_000;
/// Cells stored in one deck.
pub const MAX_DECK_CELLS: usize = 40_000;
/// Entries of `images`.
pub const MAX_IMAGES: usize = 2_000;
/// Paragraphs of one text body.
pub const MAX_BODY_PARAGRAPHS: usize = 1_000;
/// UTF-16 units of one text body, where a hard break, a slide number and an empty text count as one
/// each.
pub const MAX_BODY_UTF16: usize = 32_767;
/// The searchable text is cut at this many bytes.
pub const MAX_SEARCH_TEXT_BYTES: usize = 1 << 20;
/// A writing rule for a client, which the server does not enforce: one transaction.
pub const WRITE_MAX_TRANSACTION_BYTES: usize = 512 * 1024;

/// Characters of an id.
pub const MAX_ID_LEN: usize = 16;
/// Characters of a position.
pub const MAX_POSITION_LEN: usize = 256;
/// The positions a writer wants to choose among (writing rule W5).
pub const POSITION_CHOICES: u64 = 1_000;
/// How far past the last position a writer goes at an open end (writing rule W5).
pub const POSITION_OPEN_STEPS: u64 = 1_000;

/// UTF-16 units of a font name.
pub const MAX_FONT_UTF16: usize = 64;
/// UTF-16 units of a name.
pub const MAX_NAME_UTF16: usize = 255;
/// UTF-16 units of an alternative text.
pub const MAX_ALT_UTF16: usize = 1_024;
/// UTF-16 units of the sign of a bullet.
pub const MAX_BULLET_UTF16: usize = 4;

/// The smallest and largest side of a slide, in EMU.
pub const MIN_SLIDE_SIDE: i64 = 914_400;
pub const MAX_SLIDE_SIDE: i64 = 51_206_400;
/// The largest length, and the farthest coordinate on both sides of 0, in EMU.
pub const MAX_LENGTH: i64 = 51_206_400;
/// The largest angle, in 1/60000 of a degree.
pub const MAX_ANGLE: i64 = 21_599_999;
/// All of something, in 1/1000 of a percent.
pub const ALL_PERMILLE: i64 = 100_000;

/// The largest `mod` of a colour.
pub const MAX_LUM_MOD: i64 = 1_000_000;
/// The farthest `off` of a colour on both sides of 0.
pub const MAX_LUM_OFF: i64 = 100_000;
/// The fewest and most stops of a gradient.
pub const MIN_STOPS: usize = 2;
pub const MAX_STOPS: usize = 10;
/// The widest line, in EMU.
pub const MAX_LINE_WIDTH: i64 = 20_116_800;
/// The shortest and longest time of a transition, in milliseconds.
pub const MIN_TRANSITION_MS: i64 = 100;
pub const MAX_TRANSITION_MS: i64 = 10_000;
/// The longest side of a picture, in pixels.
pub const MAX_IMAGE_SIDE_PX: i64 = 16_384;
/// The largest index of a placeholder.
pub const MAX_PLACEHOLDER_INDEX: i64 = u32::MAX as i64;
/// The most numbers of `adjust`.
pub const MAX_ADJUST: usize = 8;
/// The most a crop takes in from outside on one side, in 1/1000 of a percent.
pub const MIN_CROP: i64 = -1_000_000;
/// The smallest font scale of `fit`, in 1/1000 of a percent.
pub const MIN_FIT_SCALE: i64 = 1_000;

/// The most level styles, for levels 0 to 8.
pub const MAX_LEVEL_STYLES: usize = 9;
/// The deepest level of a paragraph.
pub const MAX_LEVEL: i64 = 8;
/// The largest number a list can start at.
pub const MAX_LIST_START: i64 = 32_767;
/// The smallest and largest line spacing, in 1/1000 of a percent.
pub const MIN_LINE_SPACING: i64 = 10_000;
pub const MAX_LINE_SPACING: i64 = 1_000_000;
/// The most space before or after a paragraph, in 1/100 of a point.
pub const MAX_PARAGRAPH_SPACE: i64 = 158_400;
/// The smallest and largest font size, in 1/100 of a point.
pub const MIN_FONT_SIZE: i64 = 100;
pub const MAX_FONT_SIZE: i64 = 400_000;
