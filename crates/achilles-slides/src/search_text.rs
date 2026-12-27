//! What compaction takes from a deck: the text it is found by and the blobs of its pictures, which
//! the stored snapshot keeps.

use achilles_crdt::{ExtractError, ExtractedContent};
use achilles_doc_codec::parse_blob_ref;
use achilles_slide_codec::{Plain, Shape};
use uuid::Uuid;
use yrs::Doc;

use crate::project::Parts;

pub(crate) fn extract(doc: &Doc) -> Result<ExtractedContent, ExtractError> {
    let parts = Parts::of(doc);
    let raw = parts.raw();
    // From the stored entries, also one that the reading leaves out: what the document still names
    // keeps its blob.
    let sources =
        raw.images
            .iter()
            .filter_map(|(_, entry)| match entry.items().next().map(Plain::shape) {
                Some(Shape::Text(src)) => parse_blob_ref(src),
                _ => None,
            });
    let blob_ids = sources.filter_map(|id| Uuid::parse_str(id).ok()).collect();
    Ok(ExtractedContent {
        text: raw.assemble().search_text(),
        blob_ids,
    })
}
