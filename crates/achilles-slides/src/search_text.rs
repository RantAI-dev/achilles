//! What compaction takes from a deck: the text it is found by and the blobs of its pictures, which
//! the stored snapshot keeps.

use achilles_crdt::{ExtractError, ExtractedContent};
use achilles_doc_codec::parse_blob_ref;
use uuid::Uuid;
use yrs::Doc;

use crate::project::project;

pub(crate) fn extract(doc: &Doc) -> Result<ExtractedContent, ExtractError> {
    let deck = project(doc);
    let blob_ids = deck
        .images
        .values()
        .filter_map(|image| Uuid::parse_str(parse_blob_ref(&image.src)?).ok())
        .collect();
    Ok(ExtractedContent {
        text: deck.search_text(),
        blob_ids,
    })
}
