#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! achilles-crdt acceptance tests against PostgreSQL (plan section 6, PR A): the schema rules of
//! section 5 items 9 to 15, the append and read path of items 1 to 8, and quota and purge of items
//! 16 and 17. One target, so every file shares one build. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`. Written by slice TA before the build; do not edit to make a test pass.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

mod append;
mod quota_purge;
mod schema;
mod support;
