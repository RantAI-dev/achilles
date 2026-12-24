//! The keys of `dropped`: what a file or a deck has that the other side leaves out. They are
//! spelled as Sheets spells them, and the client translates each. One list for the writer and the
//! reader of Slides.

/// A picture without a file: WebP, not registered or not readable. In a file: one of another kind
/// or over a limit, one that is only linked, or a picture bullet.
pub const IMAGES: &str = "images";
/// A group whose objects do not stand together in drawing order, or that holds a placeholder or
/// a table.
pub const GROUPING: &str = "grouping";

// What only a file can have.
/// An action or an address that a link of a deck cannot hold.
pub const ACTIONS: &str = "actions";
pub const ANIMATIONS: &str = "animations";
pub const CHARTS: &str = "charts";
pub const COMMENTS: &str = "comments";
pub const CUSTOM_SHAPES: &str = "customShapes";
pub const EFFECTS: &str = "effects";
pub const EMBEDDED_FONTS: &str = "embeddedFonts";
pub const EQUATIONS: &str = "equations";
pub const GRADIENTS: &str = "gradients";
pub const HIDDEN_OBJECTS: &str = "hiddenObjects";
pub const INK: &str = "ink";
pub const MACROS: &str = "macros";
/// Video and sound.
pub const MEDIA: &str = "media";
pub const NOTES: &str = "notes";
pub const OLE_OBJECTS: &str = "oleObjects";
pub const OTHER: &str = "other";
pub const PATTERN_FILLS: &str = "patternFills";
pub const SMART_ART: &str = "smartArt";
pub const TABLES: &str = "tables";
/// A table style other than the one that draws nothing.
pub const TABLE_STYLES: &str = "tableStyles";
pub const TEXT_COLUMNS: &str = "textColumns";
/// Capitals, superscript, subscript and highlighted text, and the format of a slide number.
pub const TEXT_EFFECTS: &str = "textEffects";
pub const TRANSITIONS: &str = "transitions";
pub const VERTICAL_TEXT: &str = "verticalText";
