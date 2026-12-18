//! The byte-level merge of a compaction (plan items 19 and 8): the snapshot and the pending updates
//! apply to a fresh Yjs document, which is encoded as one v1 update and compressed with zstd. No
//! database, so the unit tests below need none.

use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

use crate::error::CrdtError;

/// Applies the snapshot `base` (a v1 update, if the head has one) and then `updates`, in order, to a
/// fresh document. A merged document that still waits for a missing predecessor is
/// `PendingStructs`: such a document is never stored (plan item 14).
pub(crate) fn replay(base: Option<&[u8]>, updates: &[&[u8]]) -> Result<Doc, CrdtError> {
    let doc = crate::new_document();
    {
        let mut txn = doc.transact_mut();
        if let Some(bytes) = base {
            let update = Update::decode_v1(bytes).map_err(|_| CrdtError::SnapshotCorrupt)?;
            txn.apply_update(update)
                .map_err(|_| CrdtError::SnapshotCorrupt)?;
        }
        for bytes in updates {
            let update = Update::decode_v1(bytes).map_err(|_| CrdtError::InvalidUpdate)?;
            txn.apply_update(update)
                .map_err(|_| CrdtError::InvalidUpdate)?;
        }
        if txn.has_missing_updates() {
            tracing::error!("merged document has pending structs, so it is not compacted");
            return Err(CrdtError::PendingStructs);
        }
    }
    Ok(doc)
}

/// The full state of `doc` as one v1 update. A state longer than `max_bytes` is
/// `SnapshotTooLarge`, and nothing is written.
pub(crate) fn encode(doc: &Doc, max_bytes: usize) -> Result<Vec<u8>, CrdtError> {
    let encoded = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    if encoded.len() > max_bytes {
        return Err(CrdtError::SnapshotTooLarge);
    }
    Ok(encoded)
}

/// Compresses the encoded state with zstd at `level`. The compressor fails only when it cannot
/// allocate, and no error variant names that, so the failure is logged and reported as an
/// unavailable payload.
pub(crate) fn compress(encoded: &[u8], level: i32) -> Result<Vec<u8>, CrdtError> {
    zstd::bulk::compress(encoded, level).map_err(|err| {
        tracing::error!(error = %err, "zstd compression of a snapshot failed");
        CrdtError::SnapshotUnavailable
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use yrs::{GetString, Text};

    use super::*;

    /// One update that inserts `chunk` into the text `body`, built on the document `doc`.
    fn text_update(doc: &Doc, chunk: &str) -> Vec<u8> {
        let text = doc.get_or_insert_text("body");
        let mut txn = doc.transact_mut();
        let len = text.len(&txn);
        text.insert(&mut txn, len, chunk);
        txn.encode_update_v1()
    }

    fn body(doc: &Doc) -> String {
        let text = doc.get_or_insert_text("body");
        let txn = doc.transact();
        text.get_string(&txn)
    }

    #[test]
    fn updates_apply_in_order_and_the_base_is_applied_first() {
        let writer = crate::new_document();
        let first = text_update(&writer, "hello ");
        let second = text_update(&writer, "world");
        let merged = replay(None, &[first.as_slice(), second.as_slice()]).expect("in order");
        assert_eq!(body(&merged), "hello world");

        let base = encode(&merged, usize::MAX).expect("fits");
        let third = text_update(&writer, "!");
        let resumed = replay(Some(&base), &[third.as_slice()]).expect("base then update");
        assert_eq!(body(&resumed), "hello world!");
    }

    #[test]
    fn an_update_with_a_missing_predecessor_is_pending_structs() {
        let writer = crate::new_document();
        let _predecessor = text_update(&writer, "a");
        let successor = text_update(&writer, "b");
        let err = replay(None, &[successor.as_slice()]).expect_err("the predecessor is missing");
        assert!(matches!(err, CrdtError::PendingStructs), "got {err:?}");
    }

    #[test]
    fn bytes_that_are_not_a_yjs_update_are_invalid_or_corrupt() {
        let garbage = vec![0xff_u8; 16];
        let err = replay(None, &[garbage.as_slice()]).expect_err("garbage update");
        assert!(matches!(err, CrdtError::InvalidUpdate), "got {err:?}");
        let err = replay(Some(&garbage), &[]).expect_err("garbage base");
        assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");
    }

    #[test]
    fn a_state_over_the_limit_is_too_large_and_one_at_the_limit_passes() {
        let writer = crate::new_document();
        let update = text_update(&writer, "a body that is longer than sixteen bytes");
        let doc = replay(None, &[update.as_slice()]).expect("valid");
        let size = encode(&doc, usize::MAX).expect("fits").len();
        assert!(matches!(
            encode(&doc, size - 1),
            Err(CrdtError::SnapshotTooLarge)
        ));
        assert_eq!(encode(&doc, size).expect("exactly the limit").len(), size);
    }

    #[test]
    fn compressed_bytes_decompress_to_the_encoded_state() {
        let encoded = vec![42_u8; 4096];
        let stored = compress(&encoded, 3).expect("zstd compresses");
        assert!(stored.len() < encoded.len());
        let back = zstd::bulk::decompress(&stored, encoded.len()).expect("zstd decodes");
        assert_eq!(back, encoded);
    }
}
