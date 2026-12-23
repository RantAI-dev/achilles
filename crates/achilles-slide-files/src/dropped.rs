//! The keys of `dropped`: what a file or a deck has that the other side leaves out. They are
//! spelled as Sheets spells them, and the client translates each. One list for the writer and the
//! reader of Slides.

/// A picture without a file: WebP, not registered or not readable.
pub const IMAGES: &str = "images";
/// A group whose objects do not stand together in drawing order, or that holds a placeholder or
/// a table.
pub const GROUPING: &str = "grouping";
