//! Which versions a pass deletes and which it keeps, with nobody else at work. Ages are set from
//! the database's clock. Written before the build; do not edit to make a test pass.

use sqlx::PgPool;

use crate::pg::TestDb;
use crate::support::{self, uploaded_a_year_ago};
use crate::thinning_support::{
    DriveFile, assert_no_drift, pinned, report, restore, settle, superseded, thin, trash, unpinned,
};

/// Runs one pass that must delete from `file` alone, and checks what is left and the ledger.
async fn keeps(pool: &PgPool, file: DriveFile, left: &[i32]) {
    let before = file.numbers(pool).await;
    settle(pool, file.org).await;
    let gone = (before.len() - left.len()) as u64;
    assert_eq!(thin(pool).await, report(u64::from(gone > 0), gone));
    assert_eq!(file.numbers(pool).await, left);
    assert_no_drift(pool, file.org).await;
}

fn numbers(spans: &[std::ops::RangeInclusive<i32>]) -> Vec<i32> {
    spans.iter().flat_map(Clone::clone).collect()
}

#[tokio::test]
async fn superseded_thirty_days_ago_goes_and_a_minute_less_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.old(pool, 1, "30 days").await;
    file.old(pool, 2, "29 days 23 hours 59 minutes").await;
    file.current(pool, 3).await;

    keeps(pool, file, &[2, 3]).await;
    db.finish().await;
}

#[tokio::test]
async fn the_thirty_days_count_from_the_supersede_not_from_the_upload() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let replaced_yesterday = file.old(pool, 1, "1 day").await;
    uploaded_a_year_ago(pool, replaced_yesterday).await;
    // Uploaded a moment ago by its row, but left long ago.
    file.old(pool, 2, "31 days").await;
    file.current(pool, 3).await;

    keeps(pool, file, &[1, 3]).await;
    db.finish().await;
}

#[tokio::test]
async fn of_102_young_versions_the_two_with_the_lowest_numbers_go() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=102, "1 day").await;
    file.current(pool, 103).await;

    keeps(pool, file, &numbers(&[3..=103])).await;
    db.finish().await;
}

/// The age that counts is each version's own, the order is by number: here the lower numbers were
/// left later than the higher ones.
#[tokio::test]
async fn the_hundred_newest_are_the_highest_numbers_not_the_latest_superseded() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=2, "1 hour").await;
    file.many(pool, 3..=102, "5 days").await;
    file.current(pool, 103).await;

    keeps(pool, file, &numbers(&[3..=103])).await;
    db.finish().await;
}

#[tokio::test]
async fn pinned_versions_and_the_current_one_take_no_place_among_the_hundred() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    for number in [1, 2, 105, 106] {
        let version = file.old(pool, number, "1 day").await;
        pinned(pool, version).await;
    }
    file.many(pool, 3..=104, "1 day").await;
    file.current(pool, 107).await;

    keeps(pool, file, &numbers(&[1..=2, 5..=107])).await;
    db.finish().await;
}

#[tokio::test]
async fn a_freshly_unpinned_version_takes_a_place_among_the_hundred() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=100, "1 day").await;
    let fresh = file.old(pool, 101, "1 day").await;
    unpinned(pool, fresh, "1 hour").await;
    file.current(pool, 102).await;

    keeps(pool, file, &numbers(&[2..=102])).await;
    db.finish().await;
}

#[tokio::test]
async fn a_freshly_unpinned_version_outside_the_hundred_stays_for_its_day() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let fresh = file.old(pool, 1, "1 day").await;
    unpinned(pool, fresh, "1 hour").await;
    file.many(pool, 2..=102, "1 day").await;
    file.current(pool, 103).await;

    keeps(pool, file, &numbers(&[1..=1, 3..=103])).await;
    db.finish().await;
}

/// The hundred are counted first, the age is asked of them after: a version that goes by its age
/// still held a place.
#[tokio::test]
async fn a_version_that_goes_by_age_still_holds_one_of_the_hundred_places() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=100, "1 day").await;
    file.old(pool, 101, "40 days").await;
    file.current(pool, 102).await;

    keeps(pool, file, &numbers(&[2..=100, 102..=102])).await;
    db.finish().await;
}

#[tokio::test]
async fn each_file_counts_its_own_hundred() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let first = DriveFile::new(pool).await;
    let second = first.beside(pool).await;
    for file in [first, second] {
        file.many(pool, 1..=60, "1 day").await;
        file.current(pool, 61).await;
    }
    settle(pool, first.org).await;

    assert_eq!(thin(pool).await, report(0, 0));
    assert_eq!(first.numbers(pool).await, numbers(&[1..=61]));
    assert_eq!(second.numbers(pool).await, numbers(&[1..=61]));
    db.finish().await;
}

#[tokio::test]
async fn the_current_version_stays_even_with_an_old_superseded_at() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let first = file.current(pool, 1).await;
    let second = file.old(pool, 2, "40 days").await;
    // The pointer went on and came back, and the row kept the old time.
    support::point(pool, file.asset, Some(second)).await;
    support::point(pool, file.asset, Some(first)).await;
    superseded(pool, first, "40 days").await;
    superseded(pool, second, "40 days").await;

    keeps(pool, file, &[1]).await;
    db.finish().await;
}

#[tokio::test]
async fn a_version_that_is_not_current_and_was_never_superseded_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.version(pool, 1).await;
    file.old(pool, 2, "40 days").await;
    file.current(pool, 3).await;
    // Its upload is old, which is not what counts.
    sqlx::query(
        "UPDATE workspace_file_versions SET created_at = now() - interval '1 year' \
         WHERE asset_id = $1 AND version_number = 1",
    )
    .bind(file.asset)
    .execute(pool)
    .await
    .unwrap();

    keeps(pool, file, &[1, 3]).await;
    db.finish().await;
}

#[tokio::test]
async fn a_pinned_version_stays_whatever_its_age_and_number() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let ancient = file.old(pool, 1, "2 years").await;
    pinned(pool, ancient).await;
    file.old(pool, 2, "40 days").await;
    file.many(pool, 3..=104, "1 day").await;
    file.current(pool, 105).await;

    keeps(pool, file, &numbers(&[1..=1, 5..=105])).await;
    db.finish().await;
}

#[tokio::test]
async fn an_unpinned_version_is_safe_for_24_hours_and_then_follows_the_rule() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let a_minute_left = file.old(pool, 1, "40 days").await;
    unpinned(pool, a_minute_left, "23 hours 59 minutes").await;
    let a_day_ago = file.old(pool, 2, "40 days").await;
    unpinned(pool, a_day_ago, "24 hours").await;
    // Unpinned long ago, but the rule still keeps it.
    let young = file.old(pool, 3, "1 day").await;
    unpinned(pool, young, "2 days").await;
    file.current(pool, 4).await;

    keeps(pool, file, &[1, 3, 4]).await;
    db.finish().await;
}

#[tokio::test]
async fn a_file_in_trash_loses_nothing_until_it_is_restored() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.old(pool, 1, "40 days").await;
    file.current(pool, 2).await;
    settle(pool, file.org).await;
    let mut tx = pool.begin().await.unwrap();
    trash(&mut tx, file).await;
    tx.commit().await.unwrap();

    assert_eq!(thin(pool).await, report(0, 0));
    assert_eq!(file.numbers(pool).await, [1, 2]);
    assert_no_drift(pool, file.org).await;

    let mut tx = pool.begin().await.unwrap();
    restore(&mut tx, file).await;
    tx.commit().await.unwrap();
    assert_eq!(thin(pool).await, report(1, 1));
    assert_eq!(file.numbers(pool).await, [2]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// Only files have a history: rows that another kind of asset somehow has stay as they are.
#[tokio::test]
async fn an_asset_that_is_not_a_file_loses_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let mut others = Vec::new();
    for kind in ["doc", "sheet", "slide", "form", "base"] {
        let other = file.beside(pool).await;
        other.old(pool, 1, "40 days").await;
        other.current(pool, 2).await;
        sqlx::query("UPDATE workspace_assets SET kind = $2 WHERE id = $1")
            .bind(other.asset)
            .bind(kind)
            .execute(pool)
            .await
            .unwrap();
        others.push((kind, other));
    }
    file.old(pool, 1, "40 days").await;
    file.current(pool, 2).await;

    keeps(pool, file, &[2]).await;
    for (kind, other) in others {
        assert_eq!(other.numbers(pool).await, [1, 2], "{kind}");
    }
    db.finish().await;
}

#[tokio::test]
async fn a_file_with_one_version_loses_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let only = file.current(pool, 1).await;
    uploaded_a_year_ago(pool, only).await;

    keeps(pool, file, &[1]).await;
    db.finish().await;
}

#[tokio::test]
async fn each_organization_is_judged_alone() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let many = DriveFile::new(pool).await;
    many.many(pool, 1..=101, "1 day").await;
    many.current(pool, 102).await;
    let old = DriveFile::new(pool).await;
    old.old(pool, 1, "40 days").await;
    old.current(pool, 2).await;
    let young = DriveFile::new(pool).await;
    young.many(pool, 1..=100, "1 day").await;
    young.current(pool, 101).await;
    for file in [many, old, young] {
        settle(pool, file.org).await;
    }

    assert_eq!(thin(pool).await, report(2, 2));
    assert_eq!(many.numbers(pool).await, numbers(&[2..=102]));
    assert_eq!(old.numbers(pool).await, [2]);
    assert_eq!(young.numbers(pool).await, numbers(&[1..=101]));
    for file in [many, old, young] {
        assert_no_drift(pool, file.org).await;
    }
    db.finish().await;
}
