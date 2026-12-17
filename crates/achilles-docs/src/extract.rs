//! Compaction extraction for Docs (W4-3 PR A, plan item 5). It reads the whole root fragment, with
//! no node-count stop, so every document the socket accepted can be extracted.

use std::collections::BTreeSet;

use achilles_crdt::{ExtractError, ExtractedContent};
use achilles_doc_codec::{blob_refs_y, plain_text, y_to_pm};
use uuid::Uuid;
use yrs::{Doc, ReadTxn, Transact};

use crate::ROOT;
use crate::convert::fragment_to_ynodes;

/// The searchable text is cut at this many bytes (plan item 5).
const MAX_TEXT_BYTES: usize = 1 << 20;

pub(crate) fn extract(doc: &Doc) -> Result<ExtractedContent, ExtractError> {
    let txn = doc.transact();
    // A document with no root has no content; it is not an error.
    let Some(fragment) = txn.get_xml_fragment(ROOT) else {
        return Ok(ExtractedContent::default());
    };
    let nodes = fragment_to_ynodes(&fragment, &txn)
        .map_err(|error| ExtractError(format!("convert: {error}")))?;
    let (pm, _repairs) =
        y_to_pm(&nodes).map_err(|error| ExtractError(format!("project: {error}")))?;
    let text = plain_text(&pm, MAX_TEXT_BYTES);
    let blob_ids: BTreeSet<Uuid> = blob_refs_y(&nodes)
        .iter()
        .map(|id| {
            Uuid::parse_str(id).map_err(|_| ExtractError("blob reference is not a UUID".into()))
        })
        .collect::<Result<_, _>>()?;
    Ok(ExtractedContent { text, blob_ids })
}
