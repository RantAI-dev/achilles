//! What a thinning pass deletes and what it leaves (plan items T1 to T14), with nobody else at work.
//! The rule itself is tested in `tests/retention.rs`. Written before the build; do not edit to make a
//! test pass.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::NoopLegalHoldGuard;
use achilles_crdt::{
    ThinningCursor, ThinningLimits, ThinningOutcome, ThinningReport, run_version_thinning_loop,
    run_version_thinning_once,
};
use sqlx::PgPool;
use tokio::sync::watch;
use tokio::time::Instant;
use uuid::Uuid;

use crate::compaction_support::{join, payload_rows, pin_rows, pins_of};
use crate::duplicate_race::wait_for_lock_waits;
use crate::support::{self, Snap, storage_key};
use crate::thinning_support::{
    DELETING, Hold, LOOKING, finished, insert_superseded, left, live, one_day, patient_limits,
    reclaim_jobs, thin, thin_with,
};
use crate::version_support::Doc;

fn set(ids: &[Uuid]) -> BTreeSet<Uuid> {
    ids.iter().copied().collect()
}

async fn keep(pool: &PgPool, org: Uuid, hours: i32, daily: i32, weekly: i32) {
    sqlx::query(
        "INSERT INTO crdt_version_retention \
         (id, org_id, keep_all_hours, keep_daily_days, keep_weekly_days) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(hours)
    .bind(daily)
    .bind(weekly)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn only_old_automatic_versions_go() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    let current = live(pool, org, asset).await;
    let day = one_day(pool, org, asset, 4).await;
    let named = Snap::new(org, asset, "checkpoint", 4).named("Signed off");
    let named = insert_superseded(pool, &named, 5, 1).await;
    let ancient = Snap::new(org, asset, "checkpoint", 4).named("First draft");
    let ancient = insert_superseded(pool, &ancient, 400, 1).await;
    let forgotten = Snap::new(org, asset, "checkpoint", 4);
    let forgotten = insert_superseded(pool, &forgotten, 400, 2).await;
    // Neither has ever been left by the head, whatever their age: no `superseded_at`.
    let working = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;
    let unmarked = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;

    let report = thin(pool).await;
    assert_eq!(
        report,
        ThinningReport {
            documents: 1,
            deleted: 4,
            held: 0,
            failed: 0
        }
    );
    assert!(!left(pool, asset).await.contains(&forgotten));
    assert_eq!(
        left(pool, asset).await,
        set(&[current, day[3], named, ancient, working, unmarked])
    );
    assert_eq!(
        payload_rows(pool, asset).await,
        4,
        "the payloads of the current, the day's last and the two named"
    );
    assert_eq!(
        thin(pool).await,
        ThinningReport::default(),
        "nothing is left to do"
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn a_version_superseded_only_now_stays_however_old_its_content_is() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    let old = live(pool, org, asset).await;
    // The state of a document nobody opened for a year.
    sqlx::query("ALTER TABLE crdt_snapshots DISABLE TRIGGER trg_crdt_snapshots_immutable")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("UPDATE crdt_snapshots SET created_at = now() - interval '1 year' WHERE id = $1")
        .bind(old)
        .execute(pool)
        .await
        .unwrap();
    // Somebody edits it, twice within a minute.
    let mut versions = vec![old];
    for _ in 0..2 {
        let next = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
        sqlx::query("UPDATE crdt_heads SET current_snapshot_id = $2 WHERE asset_id = $1")
            .bind(asset)
            .bind(next)
            .execute(pool)
            .await
            .unwrap();
        versions.push(next);
    }
    assert_eq!(thin(pool).await, ThinningReport::default());
    assert_eq!(left(pool, asset).await, set(&versions));
    doc.db.finish().await;
}

#[tokio::test]
async fn a_document_in_the_trash_is_thinned_like_any_other() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    let current = live(pool, org, asset).await;
    let day = one_day(pool, org, asset, 2).await;
    support::trash(pool, org, asset).await;
    assert_eq!(thin(pool).await.deleted, 1);
    assert_eq!(left(pool, asset).await, set(&[current, day[1]]));
    doc.db.finish().await;
}

#[tokio::test]
async fn each_organization_has_its_own_setting() {
    let doc = Doc::new().await;
    let pool = doc.pool();
    let mut documents = vec![(doc.org, doc.asset)];
    for _ in 0..2 {
        let org = support::org(pool).await;
        let owner = support::member(pool, org).await;
        documents.push((org, support::asset(pool, org, owner, "doc").await));
    }
    keep(pool, documents[1].0, 24 * 30, 30, 90).await;
    keep(pool, documents[2].0, 1, 1, 1).await;
    let mut histories = Vec::new();
    for (org, asset) in &documents {
        let current = live(pool, *org, *asset).await;
        let day = one_day(pool, *org, *asset, 3).await;
        histories.push((current, day));
    }
    assert_eq!(thin(pool).await.deleted, 5);
    let expected = [
        set(&[histories[0].0, histories[0].1[2]]),
        set(&[
            histories[1].0,
            histories[1].1[0],
            histories[1].1[1],
            histories[1].1[2],
        ]),
        set(&[histories[2].0]),
    ];
    for ((_, asset), expected) in documents.iter().zip(expected) {
        assert_eq!(left(pool, *asset).await, expected);
    }
    doc.db.finish().await;
}

#[tokio::test]
async fn an_image_gets_its_clean_up_job_when_it_leaves_the_document() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    let day = one_day(pool, org, asset, 4).await;
    let other = support::asset(pool, org, doc.actor, "doc").await;
    let other_version = live(pool, org, other).await;
    let mut blobs = Vec::new();
    for _ in 0..4 {
        blobs.push(support::blob(pool, org, 10).await);
    }
    let [later, twice, in_both, still_here] = blobs[..] else {
        unreachable!()
    };
    // The first version that goes has the later image, so an order per version would show.
    for (version, blob) in [
        (day[0], in_both),
        (day[0], twice),
        (day[1], twice),
        (day[1], still_here),
        (day[2], later),
        (day[3], still_here),
    ] {
        support::insert_pin(pool, org, asset, version, blob).await;
    }
    support::insert_pin(pool, org, other, other_version, in_both).await;

    assert_eq!(thin(pool).await.deleted, 3);
    assert_eq!(
        reclaim_jobs(pool, org).await,
        [later, twice, in_both],
        "one job each, in the order of the blob ids"
    );
    assert_eq!(pins_of(pool, day[3]).await, set(&[still_here]));
    assert_eq!(pins_of(pool, other_version).await, set(&[in_both]));
    assert_eq!(pin_rows(pool, org).await, 2);
    doc.db.finish().await;
}

#[tokio::test]
async fn the_key_of_a_version_in_the_object_store_is_queued_for_deletion() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    let snap = Snap::new(org, asset, "checkpoint", 4).in_s3();
    let moved = support::insert_snapshot(pool, &snap).await;
    crate::thinning_support::supersede_at(pool, moved, 400, 0).await;
    assert_eq!(thin(pool).await.deleted, 1);
    let keys: Vec<String> =
        sqlx::query_scalar("SELECT storage_key FROM crdt_snapshot_orphan_keys WHERE org_id = $1")
            .bind(org)
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(keys, [storage_key(org, moved)]);
    doc.db.finish().await;
}

/// `count` superseded checkpoints within one hour, five days ago.
async fn burst(pool: &PgPool, org: Uuid, asset: Uuid, count: i32) {
    sqlx::query(
        "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, kind, \
         size_bytes, sha256, compression, superseded_at) \
         SELECT gen_random_uuid(), $1, $2, 1, 0, 'checkpoint', 4, decode(repeat('07', 32), 'hex'), \
         'zstd', (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '5 days') \
             AT TIME ZONE 'UTC' + n * interval '100 milliseconds' \
         FROM generate_series(1, $3) n",
    )
    .bind(org)
    .bind(asset)
    .bind(count)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_long_history_goes_in_small_transactions() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    burst(pool, org, asset, 52).await;
    let hold = Hold::default();
    let report = finished(thin_with(pool, &hold).await);
    assert_eq!((report.documents, report.deleted), (1, 51));
    // Once while it looks, then 25, 25 and 1.
    assert_eq!(hold.times(asset), 4);
    doc.db.finish().await;
}

#[tokio::test]
async fn versions_with_many_images_go_one_by_one() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    let day = one_day(pool, org, asset, 4).await;
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         SELECT id, $1, decode(repeat('00', 32), 'hex'), 1, 'image/png', 'picture.png', 'ready', \
         'blobs/' || $1 || '/' || id, now() + interval '1 hour', now() \
         FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, 600)) b",
    )
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
         SELECT gen_random_uuid(), $1, $2, v.id, b.id \
         FROM unnest($3::uuid[]) v(id) CROSS JOIN blobs b WHERE b.org_id = $1",
    )
    .bind(org)
    .bind(asset)
    .bind(&day[..3])
    .execute(pool)
    .await
    .unwrap();
    sqlx::raw_sql(
        "CREATE TABLE job_statements (n int); \
         CREATE FUNCTION count_here() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN INSERT INTO job_statements VALUES (1); RETURN NULL; END $$; \
         CREATE TRIGGER trg_count_here AFTER INSERT ON scheduled_jobs \
         FOR EACH STATEMENT EXECUTE FUNCTION count_here();",
    )
    .execute(pool)
    .await
    .unwrap();
    let hold = Hold::default();
    assert_eq!(finished(thin_with(pool, &hold).await).deleted, 3);
    assert_eq!(hold.times(asset), 4, "a transaction for each of the three");
    assert_eq!(reclaim_jobs(pool, org).await.len(), 600);
    let statements: i64 = sqlx::query_scalar("SELECT count(*) FROM job_statements")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(statements, 1, "one trip for all 600, under the head lock");
    doc.db.finish().await;
}

/// The transaction holds the document's head, so PostgreSQL itself ends it when it takes too long.
#[tokio::test]
async fn a_deleting_transaction_has_short_timers() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    one_day(pool, org, asset, 2).await;
    let hold = Hold::default();
    let outcome = run_version_thinning_once(pool, &hold, &ThinningLimits::default(), None).await;
    finished(outcome.unwrap());
    assert_eq!(hold.times(asset), DELETING);
    let timers = hold.timers.lock().unwrap().clone().unwrap();
    assert_eq!(timers, ("2s".to_owned(), "2s".to_owned(), "5s".to_owned()));
    doc.db.finish().await;
}

/// Each statement stays within its timer, but together they take too long.
#[tokio::test]
async fn a_deleting_transaction_that_takes_too_long_as_a_whole_deletes_nothing() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    one_day(pool, org, asset, 3).await;
    sqlx::raw_sql(
        "CREATE FUNCTION slow_here() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN PERFORM pg_sleep(0.7); RETURN NULL; END $$; \
         CREATE TRIGGER trg_slow_pins AFTER DELETE ON crdt_snapshot_blob_pins \
         FOR EACH STATEMENT EXECUTE FUNCTION slow_here(); \
         CREATE TRIGGER trg_slow_versions AFTER DELETE ON crdt_snapshots \
         FOR EACH STATEMENT EXECUTE FUNCTION slow_here();",
    )
    .execute(pool)
    .await
    .unwrap();
    let limits = ThinningLimits {
        lock_limit: Duration::from_secs(1),
        ..ThinningLimits::default()
    };
    let outcome = run_version_thinning_once(pool, &NoopLegalHoldGuard, &limits, None).await;
    let report = finished(outcome.unwrap());
    assert_eq!((report.failed, report.deleted), (1, 0));
    assert_eq!(left(pool, asset).await.len(), 4);
    assert_eq!(thin(pool).await.deleted, 2, "with more time it goes");
    doc.db.finish().await;
}

/// PostgreSQL grants the head before the pass hears of it, so the time starts when the pass asks.
#[tokio::test]
async fn the_wait_for_the_head_counts_toward_the_limit() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    one_day(pool, org, asset, 3).await;
    sqlx::raw_sql(
        "CREATE FUNCTION slow_here() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN PERFORM pg_sleep(1.2); RETURN NULL; END $$; \
         CREATE TRIGGER trg_slow_versions AFTER DELETE ON crdt_snapshots \
         FOR EACH STATEMENT EXECUTE FUNCTION slow_here();",
    )
    .execute(pool)
    .await
    .unwrap();
    let mut typing = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crdt_heads WHERE asset_id = $1 FOR UPDATE")
        .bind(asset)
        .execute(&mut *typing)
        .await
        .unwrap();
    let passing = tokio::spawn({
        let pool = pool.clone();
        let limits = ThinningLimits::default();
        async move { run_version_thinning_once(&pool, &NoopLegalHoldGuard, &limits, None).await }
    });
    wait_for_lock_waits(pool, 1).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    typing.commit().await.unwrap();
    let report = finished(join(passing).await.unwrap());
    assert_eq!((report.failed, report.deleted), (1, 0));
    assert_eq!(left(pool, asset).await.len(), 4);
    doc.db.finish().await;
}

/// One document reads at most its 5,000 oldest candidates in a pass, and the last of those stays.
#[tokio::test]
async fn a_very_long_history_takes_several_passes_and_people_type_in_between() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    burst(pool, org, asset, 20_000).await;
    let newest: Uuid = sqlx::query_scalar(
        "SELECT id FROM crdt_snapshots WHERE asset_id = $1 AND superseded_at IS NOT NULL \
         ORDER BY superseded_at DESC LIMIT 1",
    )
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap();

    let passing = tokio::spawn({
        let pool = pool.clone();
        async move { thin(&pool).await }
    });
    let mut edits = 0;
    while !passing.is_finished() {
        doc.write(&[support::key_update("typed", "x")]).await;
        edits += 1;
    }
    assert_eq!(join(passing).await.deleted, 4_999);
    // One long transaction would let at most two through. How long it may take has its own test.
    assert!(edits > 5, "only {edits} edits fell into the pass");

    assert_eq!(thin(pool).await.deleted, 4_999);
    assert!(left(pool, asset).await.contains(&newest));
    doc.db.finish().await;
}

/// The documents of `orgs` new organizations with `per_org` documents each, in the order of a pass.
/// Each has two versions that go.
async fn many(doc: &Doc, orgs: usize, per_org: usize) -> Vec<ThinningCursor> {
    let pool = doc.pool();
    let mut documents = Vec::new();
    for _ in 0..orgs {
        let org_id = support::org(pool).await;
        let owner = support::member(pool, org_id).await;
        for _ in 0..per_org {
            let asset_id = support::asset(pool, org_id, owner, "doc").await;
            live(pool, org_id, asset_id).await;
            one_day(pool, org_id, asset_id, 3).await;
            documents.push(ThinningCursor { org_id, asset_id });
        }
    }
    documents.sort();
    documents
}

#[tokio::test]
async fn a_pass_goes_through_every_page_of_documents() {
    let doc = Doc::new().await;
    let documents = many(&doc, 3, 37).await;
    let report = thin(doc.pool()).await;
    assert_eq!((report.documents, report.deleted), (111, 222));
    assert_eq!(documents.len(), 111);
    assert_eq!(thin(doc.pool()).await, ThinningReport::default());
    doc.db.finish().await;
}

#[tokio::test]
async fn documents_that_always_fail_do_not_keep_the_later_ones_waiting() {
    let doc = Doc::new().await;
    let pool = doc.pool();
    let documents = many(&doc, 2, 2).await;
    let hold = Hold::failing(&[
        (documents[0].asset_id, DELETING),
        (documents[1].asset_id, DELETING),
    ]);
    let limits = ThinningLimits {
        transactions: 2,
        ..patient_limits()
    };
    let first = run_version_thinning_once(pool, &hold, &limits, None)
        .await
        .unwrap();
    let ThinningOutcome::LimitReached {
        report,
        resume_after,
    } = first
    else {
        panic!("the pass did not stop at its limit: {first:?}")
    };
    assert_eq!((report.failed, report.deleted), (2, 0));
    assert_eq!(resume_after, documents[1]);

    let second = run_version_thinning_once(pool, &hold, &patient_limits(), Some(resume_after))
        .await
        .unwrap();
    assert_eq!(
        finished(second),
        ThinningReport {
            documents: 2,
            deleted: 4,
            held: 0,
            failed: 0
        }
    );
    for cursor in &documents[..2] {
        assert_eq!(
            left(pool, cursor.asset_id).await.len(),
            4,
            "a failure deletes nothing"
        );
    }
    doc.db.finish().await;
}

/// Its rest waits for the next round: a document that is never through must not hold up the others.
#[tokio::test]
async fn a_pass_cut_off_inside_a_document_goes_on_after_it() {
    let doc = Doc::new().await;
    let pool = doc.pool();
    let documents = many(&doc, 1, 2).await;
    burst(pool, documents[0].org_id, documents[0].asset_id, 60).await;
    let limits = ThinningLimits {
        transactions: 1,
        ..patient_limits()
    };
    let first = run_version_thinning_once(pool, &NoopLegalHoldGuard, &limits, None).await;
    let ThinningOutcome::LimitReached {
        report,
        resume_after,
    } = first.unwrap()
    else {
        panic!("the pass did not stop at its limit")
    };
    assert_eq!((report.documents, report.deleted), (1, 25));
    assert_eq!(resume_after, documents[0]);
    let hold = NoopLegalHoldGuard;
    let second = run_version_thinning_once(pool, &hold, &limits, Some(resume_after)).await;
    assert_eq!(finished(second.unwrap()).deleted, 2);
    assert_eq!(
        thin(pool).await.deleted,
        62 - 25,
        "the rest, in the next round"
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn one_document_cannot_use_up_a_pass() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    burst(pool, org, asset, 60).await;
    let documents = many(&doc, 1, 1).await;
    let limits = ThinningLimits {
        transactions_per_document: 1,
        ..patient_limits()
    };
    let outcome = run_version_thinning_once(pool, &NoopLegalHoldGuard, &limits, None)
        .await
        .unwrap();
    assert_eq!(finished(outcome).deleted, 25 + 2);
    assert_eq!(left(pool, documents[0].asset_id).await.len(), 2);
    doc.db.finish().await;
}

#[tokio::test]
async fn a_held_document_keeps_everything_and_costs_no_transaction() {
    let doc = Doc::new().await;
    let pool = doc.pool();
    let documents = many(&doc, 1, 3).await;
    let hold = Hold::on(&[documents[0].asset_id, documents[1].asset_id]);
    let limits = ThinningLimits {
        transactions: 2,
        ..patient_limits()
    };
    let outcome = run_version_thinning_once(pool, &hold, &limits, None)
        .await
        .unwrap();
    assert_eq!(
        finished(outcome),
        ThinningReport {
            documents: 1,
            deleted: 2,
            held: 2,
            failed: 0
        }
    );
    assert_eq!(hold.times(documents[0].asset_id), LOOKING);
    assert_eq!(left(pool, documents[0].asset_id).await.len(), 4);
    assert_eq!(left(pool, documents[1].asset_id).await.len(), 4);
    doc.db.finish().await;
}

#[tokio::test]
async fn a_hold_that_cannot_be_read_while_looking_leaves_that_organization_alone() {
    let doc = Doc::new().await;
    let pool = doc.pool();
    let documents = many(&doc, 2, 2).await;
    let hold = Hold::failing(&[(documents[0].asset_id, LOOKING)]);
    let report = finished(thin_with(pool, &hold).await);
    assert_eq!((report.deleted, report.failed), (4, 2));
    for (cursor, count) in documents.iter().zip([4, 4, 2, 2]) {
        assert_eq!(left(pool, cursor.asset_id).await.len(), count);
    }
    doc.db.finish().await;
}

#[tokio::test]
async fn a_delete_that_misses_a_row_is_rolled_back_and_the_next_document_goes_on() {
    let doc = Doc::new().await;
    let pool = doc.pool();
    let documents = many(&doc, 1, 2).await;
    let stubborn: Uuid = sqlx::query_scalar(
        "SELECT id FROM crdt_snapshots WHERE asset_id = $1 AND superseded_at IS NOT NULL \
         ORDER BY superseded_at LIMIT 1",
    )
    .bind(documents[0].asset_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let blob = support::blob(pool, documents[0].org_id, 10).await;
    support::insert_pin(
        pool,
        documents[0].org_id,
        documents[0].asset_id,
        stubborn,
        blob,
    )
    .await;
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION keep_one() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN IF OLD.id = '{stubborn}' THEN RETURN NULL; END IF; RETURN OLD; END $$; \
         CREATE TRIGGER trg_keep_one BEFORE DELETE ON crdt_snapshots \
         FOR EACH ROW EXECUTE FUNCTION keep_one();"
    )))
    .execute(pool)
    .await
    .unwrap();

    let report = thin(pool).await;
    assert_eq!((report.failed, report.documents, report.deleted), (1, 1, 2));
    assert_eq!(left(pool, documents[0].asset_id).await.len(), 4);
    assert_eq!(pins_of(pool, stubborn).await, set(&[blob]));
    assert!(reclaim_jobs(pool, documents[0].org_id).await.is_empty());
    doc.db.finish().await;
}

#[tokio::test]
async fn the_loop_runs_again_and_stops_at_shutdown() {
    let doc = Doc::new().await;
    let (pool, org, asset) = (doc.pool(), doc.org, doc.asset);
    live(pool, org, asset).await;
    one_day(pool, org, asset, 2).await;
    let (stop, stopped) = watch::channel(false);
    let running = tokio::spawn(run_version_thinning_loop(
        pool.clone(),
        Arc::new(NoopLegalHoldGuard),
        Duration::from_millis(50),
        Duration::from_millis(100),
        stopped,
    ));
    let wait_for = async |count: usize| {
        let deadline = Instant::now() + Duration::from_secs(10);
        while left(pool, asset).await.len() != count {
            assert!(
                Instant::now() < deadline,
                "no pass came to {count} versions"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    wait_for(2).await;
    let again = Snap::new(org, asset, "checkpoint", 4);
    insert_superseded(pool, &again, 400, 0).await;
    wait_for(2).await;
    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), running)
        .await
        .expect("the loop stops")
        .unwrap();
    doc.db.finish().await;
}

#[tokio::test]
async fn a_setting_that_keeps_too_little_or_contradicts_itself_is_refused() {
    let doc = Doc::new().await;
    for (hours, daily, weekly) in [
        (0, 30, 90),
        (24 * 31, 30, 90),
        (24, 0, 90),
        (24, 91, 90),
        (24, 30, 3_651),
        (i32::MAX, i32::MAX, i32::MAX),
    ] {
        let written = sqlx::query(
            "INSERT INTO crdt_version_retention \
             (id, org_id, keep_all_hours, keep_daily_days, keep_weekly_days) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(doc.org)
        .bind(hours)
        .bind(daily)
        .bind(weekly)
        .execute(doc.pool())
        .await;
        support::expect_sqlstate(written, "23514");
    }
    keep(doc.pool(), doc.org, 3_650 * 24, 3_650, 3_650).await;
    doc.db.finish().await;
}
