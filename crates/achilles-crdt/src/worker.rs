//! The background compaction worker (plan section 5, items 26 to 28). Every poll reads the due heads
//! from `crdt_heads` by keyset, decides each with `policy::decide`, and compacts them one at a time.
//! A failed compaction records a backoff in the head. Bodies land in slice B.
#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use std::sync::Arc;

use tokio::sync::watch;

use crate::store::CrdtStore;

/// Polls the queue every `policy.poll_interval` and compacts what is due, until `shutdown` is `true`.
pub async fn run_compaction_worker(store: Arc<CrdtStore>, shutdown: watch::Receiver<bool>) {
    todo!()
}
