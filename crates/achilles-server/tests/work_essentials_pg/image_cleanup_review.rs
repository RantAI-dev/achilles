#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Review follow-up tests for `work.image_cleanup`: superseding jobs, org-wide attachment_ids,
//! escaped / entity-encoded addresses with bounded comment paging, and archived item cleanup.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_blobs::BlobReclaimHandler;
use achilles_db::jobs::{
    JobRegistry, NewScheduledJob, recover_failed_jobs, run_due_jobs_for_org, schedule_job,
};
use achilles_server::storage_boot::quota_contributors;
use achilles_tasks::items::collab::create_comment;
use achilles_tasks::items::image_cleanup::{
    WORK_IMAGE_CLEANUP_GRACE_SECS, WORK_IMAGE_CLEANUP_JOB, register_job_handlers,
};
use achilles_tasks::items::images::{ImageSize, register_image};
use achilles_tasks::items::mutations::patch_item;
use achilles_tasks::items::types::{NewWorkComment, PatchWorkItem, WorkItemChanges};
use achilles_workspace::storage::PgBlobQuotaGuard;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::Fixture;

fn registry() -> JobRegistry {
    let guard = Arc::new(PgBlobQuotaGuard::new(u64::MAX, quota_contributors()));
    let reg = register_job_handlers(JobRegistry::new()).unwrap();
    reg.register(Arc::new(BlobReclaimHandler::new().with_quota_guard(guard)))
        .unwrap()
}

async fn has_image_row(pool: &PgPool, org_id: Uuid, item_id: Uuid, blob_id: Uuid) -> bool {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(org_id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM work_item_images
             WHERE org_id = $1 AND item_id = $2 AND blob_id = $3
         )",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(blob_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    exists
}

async fn count_removed_audits(pool: &PgPool, org_id: Uuid, item_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_logs
         WHERE org_id = $1 AND action = 'work.item_image_removed'
           AND object_id = $2 AND metadata->>'blobId' = $3",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(blob_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn enqueue_cleanup_at(
    pool: &PgPool,
    org_id: Uuid,
    item_id: Uuid,
    blob_id: Uuid,
    offset_ms: i64,
) -> Uuid {
    let mut tx = pool.begin().await.unwrap();
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let id = Uuid::now_v7();
    schedule_job(
        &mut tx,
        &NewScheduledJob {
            id,
            org_id,
            kind: WORK_IMAGE_CLEANUP_JOB.to_owned(),
            run_at_ms: now_ms + offset_ms,
            payload: json!({ "itemId": item_id, "blobId": blob_id }),
            dedupe_key: None,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn set_job_run_at_offset(pool: &PgPool, job_id: Uuid, offset_secs: i64) {
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() + ($2 * interval '1 second') WHERE id = $1",
    )
    .bind(job_id)
    .bind(offset_secs)
    .execute(pool)
    .await
    .unwrap();
}

async fn first_job_id(pool: &PgPool, org_id: Uuid, item_id: Uuid, blob_id: Uuid) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM scheduled_jobs
         WHERE org_id = $1 AND kind = $2
           AND payload->>'itemId' = $3 AND payload->>'blobId' = $4
         ORDER BY created_at ASC, id ASC LIMIT 1",
    )
    .bind(org_id)
    .bind(WORK_IMAGE_CLEANUP_JOB)
    .bind(item_id.to_string())
    .bind(blob_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn grace_period_counts_from_the_save_not_from_the_wait_before_it() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "WAIT", "company").await;
    let item = f.new_item(&owner, "Waits", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob = f.seed_ready_png(owner.user_id, 64).await;

    let mut holder = f.pool().begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(f.org_id.to_string())
        .execute(&mut *holder)
        .await
        .unwrap();
    let held = sqlx::query("SELECT id FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(f.org_id)
        .bind(item_id)
        .execute(&mut *holder)
        .await
        .unwrap();
    assert_eq!(held.rows_affected(), 1);

    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };
    let release = async {
        tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
        let released_ms: i64 = sqlx::query_scalar(
            "SELECT trunc(extract(epoch FROM clock_timestamp()) * 1000)::bigint",
        )
        .fetch_one(&mut *holder)
        .await
        .unwrap();
        holder.commit().await.unwrap();
        released_ms
    };
    let (registered, released_ms) = tokio::join!(
        register_image(
            f.pool(),
            &owner,
            item_id,
            blob,
            size,
            10_000_000,
            u64::MAX,
            &contributors,
        ),
        release
    );
    registered.unwrap();

    let job = first_job_id(f.pool(), f.org_id, item_id, blob).await;
    let run_at_ms: i64 = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM run_at) * 1000)::bigint FROM scheduled_jobs WHERE id = $1",
    )
    .bind(job)
    .fetch_one(f.pool())
    .await
    .unwrap();
    assert!(
        run_at_ms >= released_ms + WORK_IMAGE_CLEANUP_GRACE_SECS * 1_000,
        "the wait for the item lock must not count toward the grace period"
    );

    f.finish().await;
}

#[tokio::test]
async fn removal_just_before_day_7_supersedes_registration_job() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "SUP1", "company").await;
    let item = f.new_item(&owner, "Supersede", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob = f.seed_ready_png(owner.user_id, 64).await;
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    register_image(
        f.pool(),
        &owner,
        item_id,
        blob,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    let saved = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                description: Some(format!("![pic](/v1/blobs/{blob})")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    // Simulate "almost day 7": registration job is due in 10 minutes; user removes the image now,
    // scheduling a fresh removal job due in 7 days.
    let reg_job = first_job_id(f.pool(), f.org_id, item_id, blob).await;
    set_job_run_at_offset(f.pool(), reg_job, 600).await;
    patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: saved.version,
            changes: WorkItemChanges {
                description: Some(String::new()),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    let reg = registry();
    // Day 7 arrives (1 hour ahead): registration job runs but defers to the pending removal job.
    let early = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        3_600,
        10,
    )
    .await
    .unwrap();
    assert_eq!(early.succeeded, 1);
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, blob).await,
        "registration job must not delete before the removal job's grace window ends"
    );

    // After the removal job's 7-day window, the image is removed.
    let later = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();
    assert_eq!(later.succeeded, 1);
    assert!(!has_image_row(f.pool(), f.org_id, item_id, blob).await);

    f.finish().await;
}

#[tokio::test]
async fn remove_put_back_remove_waits_for_last_removal() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "SUP2", "company").await;
    let item = f.new_item(&owner, "Toggle", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob = f.seed_ready_png(owner.user_id, 64).await;
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    register_image(
        f.pool(),
        &owner,
        item_id,
        blob,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    let v2 = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                description: Some(format!("![pic](/v1/blobs/{blob})")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    // First removal.
    let v3 = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: v2.version,
            changes: WorkItemChanges {
                description: Some(String::new()),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    // Put back, then remove again later.
    let v4 = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: v3.version,
            changes: WorkItemChanges {
                description: Some(format!("![pic](/v1/blobs/{blob})")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    // Make earlier jobs due in 10 minutes before the second removal schedules a new 7-day job.
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() + interval '10 minutes'
         WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(f.org_id)
    .bind(WORK_IMAGE_CLEANUP_JOB)
    .execute(f.pool())
    .await
    .unwrap();
    patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: v4.version,
            changes: WorkItemChanges {
                description: Some(String::new()),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    let reg = registry();
    let early = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        3_600,
        10,
    )
    .await
    .unwrap();
    assert!(early.succeeded >= 2);
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, blob).await,
        "earlier jobs must defer to the latest removal job"
    );

    run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();
    assert!(!has_image_row(f.pool(), f.org_id, item_id, blob).await);

    f.finish().await;
}

#[tokio::test]
async fn recovered_failed_job_defers_to_later_pending_job() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "REC", "company").await;
    let item = f.new_item(&owner, "Recovered", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob = f.seed_ready_png(owner.user_id, 64).await;
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    register_image(
        f.pool(),
        &owner,
        item_id,
        blob,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    let old_job = first_job_id(f.pool(), f.org_id, item_id, blob).await;
    sqlx::query(
        "UPDATE scheduled_jobs
         SET status = 'failed',
             attempts = 10,
             last_error = 'unknown job kind: work.image_cleanup',
             run_at = now() - interval '1 hour',
             updated_at = now() - interval '1 hour'
         WHERE id = $1",
    )
    .bind(old_job)
    .execute(f.pool())
    .await
    .unwrap();

    // Schedule a newer pending job due in 6 days.
    enqueue_cleanup_at(f.pool(), f.org_id, item_id, blob, 6 * 86_400 * 1000).await;

    let reg = registry();
    let (_shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let report = recover_failed_jobs(f.pool(), &reg, &shutdown_rx)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, blob).await,
        "recovered job must defer to a newer pending cleanup job"
    );

    f.finish().await;
}

#[tokio::test]
async fn two_due_jobs_do_not_skip_each_other_for_good() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "TWO", "company").await;
    let item = f.new_item(&owner, "Two due", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob = f.seed_ready_png(owner.user_id, 64).await;
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    register_image(
        f.pool(),
        &owner,
        item_id,
        blob,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    let first = first_job_id(f.pool(), f.org_id, item_id, blob).await;
    set_job_run_at_offset(f.pool(), first, -7_200).await;
    enqueue_cleanup_at(f.pool(), f.org_id, item_id, blob, -3_600_000).await;

    let reg = registry();
    let report = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 2);
    assert!(
        !has_image_row(f.pool(), f.org_id, item_id, blob).await,
        "two already-due jobs must not skip each other for good"
    );
    assert_eq!(
        count_removed_audits(f.pool(), f.org_id, item_id, blob).await,
        1
    );

    f.finish().await;
}

#[tokio::test]
async fn comment_attachment_ids_on_other_item_in_same_org_keeps_image() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "ORG", "company").await;
    let item1 = f.new_item(&owner, "Item 1", Some(proj), None).await;
    let item2 = f.new_item(&owner, "Item 2", Some(proj), None).await;
    let item1_id = Uuid::parse_str(&item1.id).unwrap();
    let item2_id = Uuid::parse_str(&item2.id).unwrap();
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    let b_att = f.seed_ready_png(owner.user_id, 64).await;
    let b_body_other = f.seed_ready_png(owner.user_id, 64).await;
    register_image(
        f.pool(),
        &owner,
        item1_id,
        b_att,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    register_image(
        f.pool(),
        &owner,
        item1_id,
        b_body_other,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();

    // Comment on item2 (same org): lists b_att in attachment_ids, mentions b_body_other only in body.
    create_comment(
        f.pool(),
        &owner,
        item2_id,
        None,
        NewWorkComment {
            body: format!("Mentioning /v1/blobs/{b_body_other} on another item"),
            reply_to_id: None,
            attachment_ids: vec![b_att.to_string()],
            mention_ids: Vec::new(),
        },
    )
    .await
    .unwrap();

    let reg = registry();
    run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();
    assert!(
        has_image_row(f.pool(), f.org_id, item1_id, b_att).await,
        "blob in work_comments.attachment_ids on another item in same org must stay"
    );
    assert!(
        !has_image_row(f.pool(), f.org_id, item1_id, b_body_other).await,
        "blob named only in another item's comment body must be removed"
    );

    f.finish().await;
}

#[tokio::test]
async fn escaped_and_entity_encoded_addresses_keep_image_while_nbsp_does_not() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "ESC", "company").await;
    let item = f.new_item(&owner, "Escapes", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    let b_slash = f.seed_ready_png(owner.user_id, 64).await;
    let b_dec = f.seed_ready_png(owner.user_id, 64).await;
    let b_hex = f.seed_ready_png(owner.user_id, 64).await;
    let b_named = f.seed_ready_png(owner.user_id, 64).await;
    let b_unused = f.seed_ready_png(owner.user_id, 64).await;
    for b in [b_slash, b_dec, b_hex, b_named, b_unused] {
        register_image(
            f.pool(),
            &owner,
            item_id,
            b,
            size,
            10_000_000,
            u64::MAX,
            &contributors,
        )
        .await
        .unwrap();
    }

    let escaped_slash = b_slash.to_string().replacen('-', "\\-", 2);
    let escaped_dec = b_dec.to_string().replacen('-', "&#45;", 2);
    let escaped_hex = b_hex
        .to_string()
        .to_ascii_uppercase()
        .replacen('-', "&#x2d;", 1)
        .replacen('-', "&#X2D;", 1);
    let escaped_named = b_named.to_string().replacen('-', "&hyphen;", 1);

    patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                description: Some(format!(
                    "![a](/v1/blobs/{escaped_slash}) text &nbsp; &amp; here"
                )),
                acceptance: Some(format!("See /v1/blobs/{escaped_dec}")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    // Seed > 100 comments with `&amp;` so the bounded comment page loop must cross a page boundary.
    let mut tx = f.pool().begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(f.org_id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    for i in 0..105 {
        let body = if i == 104 {
            format!("Hex ![h](/v1/blobs/{escaped_hex}) and named ![n](/v1/blobs/{escaped_named})")
        } else {
            format!("Noise comment {i} &nbsp; &amp; nothing here")
        };
        sqlx::query(
            "INSERT INTO work_comments (id, org_id, item_id, actor_id, body)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(f.org_id)
        .bind(item_id)
        .bind(owner.user_id)
        .bind(body)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    let reg = registry();
    run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        20,
    )
    .await
    .unwrap();

    assert!(
        has_image_row(f.pool(), f.org_id, item_id, b_slash).await,
        "backslash-escaped UUID must keep image"
    );
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, b_dec).await,
        "decimal-encoded hyphen UUID must keep image"
    );
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, b_hex).await,
        "hex-encoded hyphen uppercase UUID on page 2 must keep image"
    );
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, b_named).await,
        "named hyphen entity UUID on page 2 must keep image"
    );
    assert!(
        !has_image_row(f.pool(), f.org_id, item_id, b_unused).await,
        "unused image must not be kept merely because texts contain &nbsp; or &amp;"
    );

    f.finish().await;
}

#[tokio::test]
async fn archived_item_removes_unused_image_and_keeps_referenced_image() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "ARC", "company").await;
    let item = f.new_item(&owner, "Archived", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    let b_used = f.seed_ready_png(owner.user_id, 64).await;
    let b_unused = f.seed_ready_png(owner.user_id, 64).await;
    register_image(
        f.pool(),
        &owner,
        item_id,
        b_used,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    register_image(
        f.pool(),
        &owner,
        item_id,
        b_unused,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();

    let v2 = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                description: Some(format!("![keep](/v1/blobs/{b_used})")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: v2.version,
            changes: WorkItemChanges {
                is_archived: Some(true),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    let reg = registry();
    run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();

    assert!(has_image_row(f.pool(), f.org_id, item_id, b_used).await);
    assert!(
        !has_image_row(f.pool(), f.org_id, item_id, b_unused).await,
        "unused image on an archived item must be removed"
    );

    f.finish().await;
}
