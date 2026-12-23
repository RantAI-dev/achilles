//! One test per check the deleting transaction makes again under its locks. A pass is stopped in
//! front of the file's row after it chose versions 1 and 2, the change commits, and the pass goes
//! on. Written before the build; do not edit to make a test pass.

use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::thinning_hold::{DELETING, Hold, LOOKING};
use crate::thinning_support::{
    DriveFile, Stopped, assert_no_drift, audits, finished, join, ledger, move_refs, reclaim_jobs,
    refs, report, settle, thin, thin_with, trash, two_to_go, wait_until_blocked_by,
};

async fn write(stopped: &mut Stopped, sql: &'static str, id: Uuid) {
    let done = sqlx::query(sql)
        .bind(id)
        .execute(stopped.conn())
        .await
        .unwrap();
    assert_eq!(done.rows_affected(), 1);
}

/// Moves the current version pointer, as an upload or a restore does.
async fn point(stopped: &mut Stopped, file: DriveFile, version: Uuid) {
    let done =
        sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
            .bind(file.asset)
            .bind(version)
            .execute(stopped.conn())
            .await
            .unwrap();
    assert_eq!(done.rows_affected(), 1);
}

/// Deletes one version the way another writer would, with its references.
async fn delete_version(stopped: &mut Stopped, org: Uuid, version: Uuid) {
    move_refs(stopped.conn(), org, &[version], -1, 0).await;
    write(
        stopped,
        "DELETE FROM workspace_file_versions WHERE id = $1",
        version,
    )
    .await;
}

/// Version 1 is protected by the change and stays; version 2 still goes.
async fn only_the_second_goes(pool: &PgPool, file: DriveFile, stopped: Stopped) {
    assert_eq!(stopped.go().await, report(1, 1));
    assert_eq!(file.numbers(pool).await, [1, 3]);
    assert_no_drift(pool, file.org).await;
}

/// Nothing of the file may be deleted, and that is no failure.
async fn nothing_goes(pool: &PgPool, file: DriveFile, stopped: Stopped) {
    assert_eq!(stopped.go().await, report(0, 0));
    assert!(audits(pool, file.org).await.is_empty());
    assert_no_drift(pool, file.org).await;
}

#[tokio::test]
async fn check_the_file_exists_a_file_purged_in_between_is_passed_over() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    write(
        &mut stopped,
        "UPDATE workspace_assets SET current_file_version_id = NULL WHERE id = $1",
        file.asset,
    )
    .await;
    move_refs(stopped.conn(), file.org, &ids, -1, 0).await;
    sqlx::query("DELETE FROM workspace_file_versions WHERE asset_id = $1")
        .bind(file.asset)
        .execute(stopped.conn())
        .await
        .unwrap();
    write(
        &mut stopped,
        "DELETE FROM workspace_assets WHERE id = $1",
        file.asset,
    )
    .await;

    nothing_goes(pool, file, stopped).await;
    db.finish().await;
}

#[tokio::test]
async fn check_it_is_a_file_an_asset_of_another_kind_keeps_its_versions() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    write(
        &mut stopped,
        "UPDATE workspace_assets SET kind = 'doc' WHERE id = $1",
        file.asset,
    )
    .await;

    nothing_goes(pool, file, stopped).await;
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    db.finish().await;
}

#[tokio::test]
async fn check_not_in_trash_a_file_trashed_in_between_keeps_its_versions() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    trash(stopped.conn(), file).await;

    nothing_goes(pool, file, stopped).await;
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    db.finish().await;
}

/// A pass with `hold` over two files: the double's one says no, the other goes through.
async fn refused_by(
    pool: &PgPool,
    hold: impl FnOnce(Uuid) -> Hold,
) -> (DriveFile, DriveFile, (u64, u64, u64)) {
    let (file, _) = two_to_go(pool).await;
    let other = file.beside(pool).await;
    other.old(pool, 1, "40 days").await;
    other.current(pool, 2).await;
    settle(pool, file.org).await;
    let done = finished(thin_with(pool, &hold(file.asset)).await);
    (file, other, (done.held, done.failed, done.deleted))
}

#[tokio::test]
async fn check_not_held_a_hold_placed_after_the_first_question_keeps_everything() {
    let db = TestDb::new().await;
    let pool = &db.pool;

    let (file, other, done) = refused_by(pool, |asset| Hold::late(asset, DELETING)).await;

    assert_eq!(done, (1, 0, 1));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert_eq!(other.numbers(pool).await, [2]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn check_the_hold_can_be_asked_at_the_first_question() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;

    // Only the first question fails: a pass that went on would get an answer to the second.
    let done = finished(thin_with(pool, &Hold::failing_once(file.asset, LOOKING)).await);

    assert_eq!((done.held, done.failed, done.deleted), (0, 1, 0));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert!(audits(pool, file.org).await.is_empty());
    assert_eq!(thin(pool).await, report(1, 2), "once it can be asked again");
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn check_the_hold_can_be_asked_at_the_second_question() {
    let db = TestDb::new().await;
    let pool = &db.pool;

    let (file, other, done) = refused_by(pool, |asset| Hold::failing(&[(asset, DELETING)])).await;

    assert_eq!(done, (0, 1, 1));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert_eq!(other.numbers(pool).await, [2]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn check_not_pinned_a_chosen_version_pinned_in_between_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    write(
        &mut stopped,
        "UPDATE workspace_file_versions SET is_pinned = true WHERE id = $1",
        ids[0],
    )
    .await;

    only_the_second_goes(pool, file, stopped).await;
    db.finish().await;
}

#[tokio::test]
async fn check_not_freshly_unpinned_a_version_pinned_and_unpinned_in_between_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    write(
        &mut stopped,
        "UPDATE workspace_file_versions SET is_pinned = false, unpinned_at = now() \
         WHERE id = $1",
        ids[0],
    )
    .await;

    only_the_second_goes(pool, file, stopped).await;
    db.finish().await;
}

/// Version 1 is current again and still carries its old time, so nothing but being current keeps
/// it.
#[tokio::test]
async fn check_not_current_a_chosen_version_made_current_again_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    point(&mut stopped, file, ids[0]).await;
    write(
        &mut stopped,
        "UPDATE workspace_file_versions SET superseded_at = now() - interval '40 days' \
         WHERE id = $1",
        ids[0],
    )
    .await;

    only_the_second_goes(pool, file, stopped).await;
    db.finish().await;
}

/// Versions 1 and 2 are chosen for their rank, which does not need `superseded_at`, so nothing but
/// the missing time keeps version 1.
#[tokio::test]
async fn check_superseded_a_chosen_version_with_no_superseded_at_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=102, "1 day").await;
    file.current(pool, 103).await;
    settle(pool, file.org).await;
    let lowest: Uuid = sqlx::query_scalar(
        "SELECT id FROM workspace_file_versions WHERE asset_id = $1 AND version_number = 1",
    )
    .bind(file.asset)
    .fetch_one(pool)
    .await
    .unwrap();
    let mut stopped = Stopped::before(pool, file).await;
    write(
        &mut stopped,
        "UPDATE workspace_file_versions SET superseded_at = NULL WHERE id = $1",
        lowest,
    )
    .await;

    assert_eq!(stopped.go().await, report(1, 1));

    let left: Vec<i32> = (1..=103).filter(|number| *number != 2).collect();
    assert_eq!(file.numbers(pool).await, left);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// Restored and replaced again: an old version like before, but its thirty days start anew.
#[tokio::test]
async fn check_age_again_a_version_superseded_anew_in_between_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;
    point(&mut stopped, file, ids[0]).await;
    point(&mut stopped, file, ids[2]).await;

    only_the_second_goes(pool, file, stopped).await;
    db.finish().await;
}

/// Versions 1 and 2 are chosen because 100 newer ones exist. One of those goes meanwhile, so
/// version 2 is among the hundred again.
#[tokio::test]
async fn check_ranks_again_a_version_back_among_the_hundred_stays() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=102, "1 day").await;
    file.current(pool, 103).await;
    settle(pool, file.org).await;
    let newest: Uuid = sqlx::query_scalar(
        "SELECT id FROM workspace_file_versions WHERE asset_id = $1 AND version_number = 102",
    )
    .bind(file.asset)
    .fetch_one(pool)
    .await
    .unwrap();
    let mut stopped = Stopped::before(pool, file).await;
    delete_version(&mut stopped, file.org, newest).await;

    assert_eq!(stopped.go().await, report(1, 1));

    let left: Vec<i32> = (2..=101).chain([103]).collect();
    assert_eq!(file.numbers(pool).await, left);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn check_every_chosen_row_goes_a_delete_that_misses_one_rolls_everything_back() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let other = file.beside(pool).await;
    other.old(pool, 2, "40 days").await;
    other.current(pool, 3).await;
    settle(pool, file.org).await;
    let blob: Uuid =
        sqlx::query_scalar("SELECT blob_id FROM workspace_file_versions WHERE id = $1")
            .bind(ids[1])
            .fetch_one(pool)
            .await
            .unwrap();
    let before = ledger(pool, file.org).await;
    // The database keeps version 1 without saying so.
    sqlx::raw_sql(
        "CREATE FUNCTION keep_one() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN IF OLD.version_number = 1 THEN RETURN NULL; END IF; RETURN OLD; END $$; \
         CREATE TRIGGER trg_keep_one BEFORE DELETE ON workspace_file_versions \
         FOR EACH ROW EXECUTE FUNCTION keep_one();",
    )
    .execute(pool)
    .await
    .unwrap();

    let done = finished(thin_with(pool, &Hold::default()).await);

    assert_eq!((done.failed, done.files, done.deleted), (1, 1, 1));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert_eq!(other.numbers(pool).await, [3], "the next file goes on");
    assert_eq!(refs(pool, file.org, blob).await, Some((1, 0)));
    assert_eq!(ledger(pool, file.org).await, (before.0 - 200, before.1));
    assert_eq!(reclaim_jobs(pool, file.org).await.len(), 1);
    let audited: Vec<Uuid> = audits(pool, file.org)
        .await
        .into_iter()
        .map(|(asset, _)| asset)
        .collect();
    assert_eq!(audited, [other.asset]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// A hold writer locks the asset row `FOR KEY SHARE`, which only `FOR UPDATE` waits for.
#[tokio::test]
async fn the_deleting_transaction_waits_for_a_key_share_on_the_asset_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let mut holder = pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR KEY SHARE")
        .bind(file.asset)
        .execute(&mut *holder)
        .await
        .unwrap();
    let mut passing = Some(tokio::spawn({
        let pool = pool.clone();
        async move { thin(&pool).await }
    }));

    wait_until_blocked_by(pool, pid, &mut passing).await;
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    holder.commit().await.unwrap();

    assert_eq!(join(passing.unwrap()).await, report(1, 2));
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}
