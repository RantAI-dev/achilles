#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! W4-2c slice A acceptance tests: the Workspace org storage ledger and quota guard against
//! PostgreSQL. One target, so every file shares one build. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`. Written by slice A's test author before the build; do not edit to make a test
//! pass. The behaviour items are Behaviour 3 to 10 of the W4-2c plan, plus Decisions 5, 11 and 13.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "../support/events.rs"]
mod events;

mod asset_guard;
mod blob_guard;
mod ledger;
mod prune;
mod reconcile;
mod retry;
mod support;
