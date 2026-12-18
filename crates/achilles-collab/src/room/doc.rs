//! Building and measuring a room's document (W4-3 PR B, plan items 11 and 15). A stored state that
//! does not apply cleanly, or that leaves blocks pending, is unusable: the room cannot serve it.

use achilles_crdt::{CrdtAssetHandler, DocState};
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, TransactionMut, Update};

use super::Live;

/// Builds the document of `state` and the handler's state for it, with the document's full encoded
/// size. `None` when the state is unusable.
pub(crate) fn build_live(
    state: &DocState,
    handler: &dyn CrdtAssetHandler,
) -> Option<(Live, usize)> {
    let doc = achilles_crdt::new_document();
    {
        let mut txn = doc.transact_mut();
        if let Some(snapshot) = state.snapshot.as_deref() {
            apply(&mut txn, snapshot)?;
        }
        for stored in &state.updates {
            apply(&mut txn, &stored.payload)?;
        }
        if txn.store().pending_update().is_some() || txn.store().pending_ds().is_some() {
            return None;
        }
    }
    let real = measure(&doc);
    let state = handler.room_state(&doc);
    Some((Live { doc, state }, real))
}

fn apply(txn: &mut TransactionMut<'_>, bytes: &[u8]) -> Option<()> {
    let update = Update::decode_v1(bytes).ok()?;
    txn.apply_update(update).ok()
}

/// The document's full encoded size in bytes.
pub(crate) fn measure(doc: &Doc) -> usize {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
        .len()
}

/// True when an encoded update carries no block and no delete.
pub(crate) fn is_empty_update(bytes: &[u8]) -> bool {
    Update::decode_v1(bytes).is_ok_and(|update| update.is_empty())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use yrs::{Text, Transact};

    use super::*;

    #[test]
    fn only_an_update_with_no_block_and_no_delete_is_empty() {
        assert!(is_empty_update(Update::EMPTY_V1));
        assert!(
            !is_empty_update(&[0xff, 0xff, 0xff]),
            "bytes that do not decode are not an empty update"
        );
        let doc = Doc::new();
        let text = doc.get_or_insert_text("body");
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, 0, "hello");
        let update = txn.encode_update_v1();
        assert!(!is_empty_update(&update));
    }
}
