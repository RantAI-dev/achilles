#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Version history of Drive files against PostgreSQL: the columns, the trigger that keeps
//! `superseded_at`, the migration on a live database and the thumbnail route's version rule.
//! Written before the build; do not edit to make a test pass. Needs `--features pg-tests`,
//! `TEST_DATABASE_URL` and, for the thumbnail route, `TEST_S3_*`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[allow(dead_code, reason = "the recorder is shared with other test binaries")]
#[path = "../../achilles-workspace/tests/support/events.rs"]
mod events;

#[path = "file_versions_pg/migration.rs"]
mod migration;
#[path = "file_versions_pg/schema.rs"]
mod schema;
#[path = "file_versions_pg/support.rs"]
mod support;
#[path = "file_versions_pg/thinning_checks.rs"]
mod thinning_checks;
#[path = "file_versions_pg/thinning_hold.rs"]
mod thinning_hold;
#[path = "file_versions_pg/thinning_limits.rs"]
mod thinning_limits;
#[path = "file_versions_pg/thinning_races.rs"]
mod thinning_races;
#[path = "file_versions_pg/thinning_rule.rs"]
mod thinning_rule;
#[path = "file_versions_pg/thinning_storage.rs"]
mod thinning_storage;
#[path = "file_versions_pg/thinning_support.rs"]
mod thinning_support;
#[path = "file_versions_pg/thumbnail.rs"]
mod thumbnail;
