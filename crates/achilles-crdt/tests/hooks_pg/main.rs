#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Plain-SQL tests for `CrdtQuotaContributor`, `CrdtPurgeHook` and `CrdtDuplicateHook`.
//!
//! Imports only those three hooks from `achilles_crdt` and seeds every row directly with SQL.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

mod duplicate;
mod duplicate_errors;
mod purge;
mod quota;
mod service;
mod support;
mod support_rows;
