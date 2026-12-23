#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! achilles-crdt acceptance tests against PostgreSQL (plan section 6). PR A: the schema rules of
//! section 5 items 9 to 15, the append and read path of items 1 to 8, and quota and purge of items
//! 16 and 17. PR B (slice TB): compaction, checkpoints, the worker and the concurrency tests of items
//! 18 to 28 and 25a. The no-database `policy` target is a separate file. One target, so every file
//! shares one build. Needs `--features pg-tests` and `TEST_DATABASE_URL`. Written before the build;
//! do not edit to make a test pass.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

mod append;
mod checkpoint;
mod compaction;
mod compaction_support;
mod concurrency;
mod duplicate;
mod duplicate_race;
mod duplicate_rules;
mod org_delete_race;
mod quota_purge;
mod reservation_ledger;
mod restore;
mod restore_races;
mod schema;
mod support;
mod thinning;
mod thinning_races;
mod thinning_support;
mod version_races;
mod version_read;
mod version_support;
mod version_upkeep;
mod versions;
mod worker;
