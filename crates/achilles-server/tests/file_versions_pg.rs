#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Version history of Drive files against PostgreSQL: the columns, the trigger that keeps
//! `superseded_at`, the migration on a live database, the thumbnail route's version rule, the
//! upload of a new version and its races. Written before the build; do not edit to make a test
//! pass. Needs `--features pg-tests`, `TEST_DATABASE_URL` and, for the thumbnail route,
//! `TEST_S3_*`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[allow(dead_code, reason = "the recorder is shared with other test binaries")]
#[path = "../../achilles-workspace/tests/support/events.rs"]
mod events;

#[path = "file_versions_pg/history.rs"]
mod history;
#[path = "file_versions_pg/history_reads.rs"]
mod history_reads;
#[path = "file_versions_pg/migration.rs"]
mod migration;
#[path = "file_versions_pg/new_version.rs"]
mod new_version;
#[path = "file_versions_pg/no_storage.rs"]
mod no_storage;
#[path = "file_versions_pg/pin_races.rs"]
mod pin_races;
#[path = "file_versions_pg/pins.rs"]
mod pins;
#[path = "file_versions_pg/restore.rs"]
mod restore;
#[path = "file_versions_pg/restore_races.rs"]
mod restore_races;
#[path = "file_versions_pg/restore_thinning.rs"]
mod restore_thinning;
#[path = "file_versions_pg/rows.rs"]
mod rows;
#[path = "file_versions_pg/schema.rs"]
mod schema;
#[path = "file_versions_pg/storage_mix.rs"]
mod storage_mix;
#[path = "file_versions_pg/store.rs"]
mod store;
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
#[path = "file_versions_pg/version_races.rs"]
mod version_races;
#[path = "file_versions_pg/world.rs"]
mod world;
