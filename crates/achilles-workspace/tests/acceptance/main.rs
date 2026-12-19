#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Workspace acceptance tests against PostgreSQL (plan section 8): Spaces, My Drive assets,
//! lists, team Spaces, org tuples, the predicate parity of A14, and the share links of W4-2b PR C. One target, so every file
//! shares one build. Needs `--features pg-tests` and `TEST_DATABASE_URL`; `tuples_golden` is its
//! own target and needs no database.
//! Written by the lead before the build; do not edit to make a test pass.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

mod assets;
mod crdt_duplicate;
mod crdt_duplicate_quota;
mod lists;
mod org_tuples;
mod remaining_grants;
mod share_link_expiry;
mod share_link_gate;
mod share_links;
mod sharing;
mod sharing_notify;
mod spaces;
mod spaces_pool;
mod support;
mod team_default_space;
mod team_space;
