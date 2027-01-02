#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The schema rules of the CRDT tables and three duplicate-hook rules, against PostgreSQL:
//! plain SQL rows, no document code.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

mod duplicate_rules;
mod schema;
mod support;
