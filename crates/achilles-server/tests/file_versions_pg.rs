#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Version history of Drive files against PostgreSQL: the columns, the trigger that keeps
//! `superseded_at` and the migration on a live database.
//! Written before the build; do not edit to make a test pass. Needs `--features pg-tests`
//! and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "file_versions_pg/migration.rs"]
mod migration;
#[path = "file_versions_pg/schema.rs"]
mod schema;
#[path = "file_versions_pg/support.rs"]
mod support;
