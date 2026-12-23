//! The new columns with their CHECKs, the partial index thinning reads, and the trigger that
//! keeps `superseded_at` for every writer of the current version pointer.

use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{
    NEW_COLUMNS, file_asset, member, org, point, row_stamp, superseded, superseded_now,
    uploaded_a_year_ago, version,
};

#[tokio::test]
async fn the_version_row_gets_five_nullable_columns_without_defaults() {
    let db = TestDb::new().await;

    let columns: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT column_name::text, data_type::text, is_nullable::text, column_default::text \
         FROM information_schema.columns \
         WHERE table_name = 'workspace_file_versions' AND column_name = ANY ($1) \
         ORDER BY column_name",
    )
    .bind(NEW_COLUMNS.map(str::to_owned).to_vec())
    .fetch_all(&db.pool)
    .await
    .unwrap();

    let types = [
        "text",
        "integer",
        "timestamp with time zone",
        "timestamp with time zone",
        "uuid",
    ];
    let expected: Vec<_> = NEW_COLUMNS
        .iter()
        .zip(types)
        .map(|(name, kind)| ((*name).to_owned(), kind.to_owned(), "YES".to_owned(), None))
        .collect();
    assert_eq!(columns, expected);
    // The uploaded blob may be reclaimed while its version stays.
    let keys: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_constraint c \
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) \
         WHERE c.conrelid = 'workspace_file_versions'::regclass AND c.contype = 'f' \
           AND a.attname = 'uploaded_blob_id'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(keys, 0, "uploaded_blob_id has no foreign key");
    db.finish().await;
}

/// One file version to write the new columns of.
async fn one_version(pool: &PgPool) -> Uuid {
    let org = org(pool).await;
    let owner = member(pool, org).await;
    let asset = file_asset(pool, org, owner).await;
    version(pool, org, asset, 1).await
}

/// The SQLSTATE of a refused write, `None` when it was accepted.
fn state_of(result: Result<sqlx::postgres::PgQueryResult, sqlx::Error>) -> Option<String> {
    match result {
        Ok(done) => {
            assert_eq!(done.rows_affected(), 1);
            None
        }
        Err(err) => Some(
            err.as_database_error()
                .and_then(|db| db.code())
                .expect("a database error")
                .into_owned(),
        ),
    }
}

#[tokio::test]
async fn a_version_filename_is_1_to_255_characters() {
    let db = TestDb::new().await;
    let version = one_version(&db.pool).await;
    // Two bytes each in UTF-8, so a byte count would refuse the longest name.
    let cases = [
        (String::new(), Some("23514")),
        ("a".to_owned(), None),
        ("é".repeat(255), None),
        ("é".repeat(256), Some("23514")),
    ];

    for (name, refused) in cases {
        let result = sqlx::query("UPDATE workspace_file_versions SET filename = $2 WHERE id = $1")
            .bind(version)
            .bind(&name)
            .execute(&db.pool)
            .await;
        assert_eq!(
            state_of(result).as_deref(),
            refused,
            "{} characters",
            name.chars().count()
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_restored_from_version_is_above_zero() {
    let db = TestDb::new().await;
    let version = one_version(&db.pool).await;

    for (number, refused) in [
        (Some(-1), Some("23514")),
        (Some(0), Some("23514")),
        (Some(1), None),
        (None, None),
    ] {
        let result = sqlx::query(
            "UPDATE workspace_file_versions SET restored_from_version = $2 WHERE id = $1",
        )
        .bind(version)
        .bind(number)
        .execute(&db.pool)
        .await;
        assert_eq!(state_of(result).as_deref(), refused, "{number:?}");
    }
    db.finish().await;
}

#[tokio::test]
async fn the_thinning_index_covers_the_unpinned_superseded_versions() {
    let db = TestDb::new().await;

    let indexes: Vec<(String, bool, bool, Option<String>)> = sqlx::query_as(
        "SELECT (SELECT string_agg(a.attname, ',' ORDER BY k.position) \
                 FROM unnest(x.indkey) WITH ORDINALITY k (attnum, position) \
                 JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum), \
                x.indisvalid, x.indisunique, pg_get_expr(x.indpred, x.indrelid) \
         FROM pg_index x WHERE x.indrelid = 'workspace_file_versions'::regclass \
         ORDER BY 1, 4",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();

    let thinning: Vec<_> = indexes
        .iter()
        .filter(|index| index.0 == "org_id,asset_id,version_number")
        .collect();
    assert_eq!(
        thinning,
        [&(
            "org_id,asset_id,version_number".to_owned(),
            true,
            false,
            Some("((NOT is_pinned) AND (superseded_at IS NOT NULL))".to_owned()),
        )],
        "{indexes:?}"
    );
    // The five the table had and this one: no other index.
    assert_eq!(indexes.len(), 6, "{indexes:?}");
    db.finish().await;
}

/// A file with versions 1 to 3 and no current one.
async fn three_versions(pool: &PgPool, org: Uuid) -> (Uuid, [Uuid; 3]) {
    let owner = member(pool, org).await;
    let asset = file_asset(pool, org, owner).await;
    let versions = [
        version(pool, org, asset, 1).await,
        version(pool, org, asset, 2).await,
        version(pool, org, asset, 3).await,
    ];
    (asset, versions)
}

#[tokio::test]
async fn the_first_current_version_supersedes_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let (asset, versions) = three_versions(pool, org).await;

    point(pool, asset, Some(versions[0])).await;

    for version in versions {
        assert_eq!(superseded(pool, version).await, None);
    }
    db.finish().await;
}

#[tokio::test]
async fn moving_the_pointer_keeps_superseded_at_both_ways_and_when_it_is_cleared() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let (asset, [first, second, _]) = three_versions(pool, org).await;
    uploaded_a_year_ago(pool, first).await;
    uploaded_a_year_ago(pool, second).await;
    point(pool, asset, Some(first)).await;

    point(pool, asset, Some(second)).await;
    assert_eq!(superseded_now(pool, first).await, Some(true));
    assert_eq!(superseded_now(pool, second).await, None);

    point(pool, asset, Some(first)).await;
    assert_eq!(superseded_now(pool, first).await, None);
    assert_eq!(superseded_now(pool, second).await, Some(true));

    // As purge does before it deletes the rows.
    point(pool, asset, None).await;
    assert_eq!(superseded_now(pool, first).await, Some(true));
    db.finish().await;
}

#[tokio::test]
async fn a_superseded_time_stays_when_the_pointer_moves_on_or_the_file_changes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let (asset, [first, second, third]) = three_versions(pool, org).await;
    let (other, [other_first, other_second, _]) = three_versions(pool, org).await;
    point(pool, other, Some(other_first)).await;
    point(pool, asset, Some(first)).await;
    point(pool, asset, Some(second)).await;
    let at = superseded(pool, first).await;
    assert!(at.is_some(), "version 1 was superseded");

    point(pool, asset, Some(second)).await;
    sqlx::query("UPDATE workspace_assets SET title = 'renamed.jpg' WHERE id = $1")
        .bind(asset)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(superseded(pool, second).await, None);
    point(pool, asset, Some(third)).await;

    assert_eq!(superseded(pool, first).await, at);
    assert!(superseded(pool, second).await > at);
    assert_eq!(superseded(pool, third).await, None);
    assert_eq!(superseded(pool, other_first).await, None);
    assert_eq!(superseded(pool, other_second).await, None);
    db.finish().await;
}

#[tokio::test]
async fn a_file_update_that_keeps_the_current_version_writes_no_version_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let (asset, [first, second, _]) = three_versions(pool, org).await;
    point(pool, asset, Some(first)).await;
    point(pool, asset, Some(second)).await;
    let before = [row_stamp(pool, first).await, row_stamp(pool, second).await];

    sqlx::query("UPDATE workspace_assets SET title = 'renamed.jpg' WHERE id = $1")
        .bind(asset)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(
        [row_stamp(pool, first).await, row_stamp(pool, second).await],
        before,
        "a new title"
    );

    point(pool, asset, Some(second)).await;
    assert_eq!(
        [row_stamp(pool, first).await, row_stamp(pool, second).await],
        before,
        "the same pointer again"
    );
    db.finish().await;
}

#[tokio::test]
async fn deleting_an_organization_with_superseded_versions_still_works() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let (asset, [first, second, _]) = three_versions(pool, org).await;
    point(pool, asset, Some(first)).await;
    point(pool, asset, Some(second)).await;
    assert!(superseded(pool, first).await.is_some());

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();

    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_file_versions WHERE org_id = $1")
            .bind(org)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(left, 0);
    db.finish().await;
}
