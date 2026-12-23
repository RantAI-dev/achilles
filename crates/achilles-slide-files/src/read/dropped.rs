//! What a file has that the deck leaves out, counted by a fixed key that the client translates.

use std::collections::BTreeMap;

use achilles_office::Dropped;

pub(crate) const ACTIONS: &str = "actions";
pub(crate) const ANIMATIONS: &str = "animations";
pub(crate) const CHARTS: &str = "charts";
pub(crate) const COMMENTS: &str = "comments";
pub(crate) const CUSTOM_SHAPES: &str = "customShapes";
pub(crate) const EFFECTS: &str = "effects";
pub(crate) const EMBEDDED_FONTS: &str = "embeddedFonts";
pub(crate) const EQUATIONS: &str = "equations";
pub(crate) const GRADIENTS: &str = "gradients";
pub(crate) const HIDDEN_OBJECTS: &str = "hiddenObjects";
pub(crate) const INK: &str = "ink";
pub(crate) const MACROS: &str = "macros";
pub(crate) const MEDIA: &str = "media";
pub(crate) const NOTES: &str = "notes";
pub(crate) const OLE_OBJECTS: &str = "oleObjects";
pub(crate) const OTHER: &str = "other";
pub(crate) const PATTERN_FILLS: &str = "patternFills";
pub(crate) const PICTURES: &str = "pictures";
pub(crate) const SMART_ART: &str = "smartArt";
pub(crate) const TABLES: &str = "tables";
pub(crate) const TEXT_COLUMNS: &str = "textColumns";
pub(crate) const TRANSITIONS: &str = "transitions";
pub(crate) const VERTICAL_TEXT: &str = "verticalText";

#[derive(Debug, Default)]
pub(crate) struct Counter(BTreeMap<&'static str, u64>);

impl Counter {
    pub(crate) fn add(&mut self, feature: &'static str) {
        self.add_all(feature, 1);
    }

    pub(crate) fn add_all(&mut self, feature: &'static str, count: u64) {
        if count > 0 {
            *self.0.entry(feature).or_default() += count;
        }
    }

    /// Each feature once, ordered by its key.
    pub(crate) fn list(self) -> Vec<Dropped> {
        let entries = self.0.into_iter();
        entries
            .map(|(key, count)| Dropped::new(key, count))
            .collect()
    }
}
