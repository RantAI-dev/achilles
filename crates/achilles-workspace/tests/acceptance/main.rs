#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Workspace acceptance tests against PostgreSQL (plan section 8): Spaces, My Drive assets,
//! lists, team Spaces, org tuples and the predicate parity of A14. One target, so every file
//! shares one build. Needs `--features pg-tests` and `TEST_DATABASE_URL`; `tuples_golden` is its
//! own target and needs no database.
//! Written by the lead before the build; do not edit to make a test pass.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

mod assets;
mod lists;
mod spaces;
#[allow(dead_code, reason = "helpers for suites added in later commits")]
mod support;
