//! Two people who each delete everything while apart and undo it: what both send is taken.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]

#[allow(dead_code, reason = "each test file uses a part of the support")]
mod cost_support;

use cost_support::*;
use yrs::XmlFragment;

fn both_delete_everything_and_undo(paragraphs: u32) {
    let stored = typed(&[2], paragraphs, &["alpha beta"]);
    let queues = [3, 4].map(|client| {
        let writer = Writer::joined(client, &stored);
        let mut undo = undo_manager(&writer);
        let delete = writer.edit(|root, txn| root.remove_range(txn, 0, paragraphs));
        assert!(undo.undo_blocking());
        [delete, writer.sent()]
    });
    let mut room = Room::over(handler(), &stored);

    for update in queues.iter().flatten() {
        assert_eq!(room.run(update).err(), None);
    }

    assert_eq!(blocks(&room.doc), 2 * paragraphs);
}

#[tokio::test]
async fn two_offline_undos_of_delete_everything_pass() {
    both_delete_everything_and_undo(200);
}

/// The two undos together fill the document to its block limit.
#[tokio::test]
async fn two_offline_undos_pass_in_the_largest_document() {
    both_delete_everything_and_undo(20_000);
}
