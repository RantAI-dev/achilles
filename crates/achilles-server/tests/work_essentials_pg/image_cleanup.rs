#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Scheduled cleanup tests for unused `work_item_images` rows (`work.image_cleanup`).

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_blobs::{BLOB_RECLAIM_GRACE_SECS, BLOB_RECLAIM_JOB, BlobReclaimHandler};
use achilles_db::jobs::{
    JobOutcome, JobRegistry, NewScheduledJob, recover_failed_jobs, run_due_job,
    run_due_jobs_for_org, schedule_job,
};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_server::storage_boot::{quota_contributors, workspace_hooks};
use achilles_tasks::items::collab::create_comment;
use achilles_tasks::items::image_cleanup::{
    WORK_IMAGE_CLEANUP_GRACE_SECS, WORK_IMAGE_CLEANUP_JOB, register_job_handlers,
};
use achilles_tasks::items::images::{ImageSize, register_image};
use achilles_tasks::items::mutations::{bulk_edit_items, create_item_with_images, patch_item};
use achilles_tasks::items::types::{
    BulkEditTarget, BulkEditWorkItems, NewWorkComment, NewWorkItem, PatchWorkItem, WorkItemChanges,
};
use achilles_workspace::storage::PgBlobQuotaGuard;
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use serde_json::{Map, json};
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::support::Fixture;

fn cleanup_and_reclaim_registry(limit: u64) -> JobRegistry {
    let contributors = quota_contributors();
    let guard = Arc::new(PgBlobQuotaGuard::new(limit, contributors));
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

async fn has_blob_row(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE org_id = $1 AND id = $2)")
        .bind(org_id)
        .bind(blob_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn count_cleanup_jobs(pool: &PgPool, org_id: Uuid, item_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM scheduled_jobs
         WHERE org_id = $1 AND kind = $2
           AND payload->>'itemId' = $3
           AND payload->>'blobId' = $4",
    )
    .bind(org_id)
    .bind(WORK_IMAGE_CLEANUP_JOB)
    .bind(item_id.to_string())
    .bind(blob_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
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

async fn move_jobs_due_now(pool: &PgPool, org_id: Uuid, kind: &str) {
    sqlx::query(
        "UPDATE scheduled_jobs
         SET run_at = now() - interval '1 second'
         WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org_id)
    .bind(kind)
    .execute(pool)
    .await
    .unwrap();
}

async fn enqueue_cleanup_due_now(pool: &PgPool, org_id: Uuid, item_id: Uuid, blob_id: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    schedule_job(
        &mut tx,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: WORK_IMAGE_CLEANUP_JOB.to_owned(),
            run_at_ms: now_ms - 1_000,
            payload: json!({ "itemId": item_id, "blobId": blob_id }),
            dedupe_key: None,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn registered_but_never_saved_is_removed_and_quota_falls_after_reclaim() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "CLN", "company").await;
    let item = f.new_item(&owner, "Draft", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

    let contributors = quota_contributors();
    let limit: u64 = 100_000;
    let hooks = workspace_hooks(limit, &contributors).unwrap();
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(f.pool().clone()));
    let ws = WorkspaceService::new(f.pool().clone(), perm, hooks);
    let ws_caller = WorkspaceCaller {
        user_id: owner.user_id,
        org_id: f.org_id,
        role: OrgRole::Owner,
        request_id: None,
    };

    let blob = f.seed_ready_png(owner.user_id, 12_345).await;
    register_image(
        f.pool(),
        &owner,
        item_id,
        blob,
        ImageSize {
            width: 320,
            height: 240,
        },
        10_000_000,
        limit,
        &contributors,
    )
    .await
    .unwrap();

    // Job is scheduled ~7 days out, not immediately due.
    assert_eq!(
        count_cleanup_jobs(f.pool(), f.org_id, item_id, blob).await,
        1
    );
    let reg = cleanup_and_reclaim_registry(limit);
    let early = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS - 600,
        10,
    )
    .await
    .unwrap();
    assert_eq!(early.processed, 0);
    assert!(has_image_row(f.pool(), f.org_id, item_id, blob).await);
    assert_eq!(ws.get_storage(&ws_caller).await.unwrap().used_bytes, 12_345);

    // Move past the 7-day grace window: row goes, audit is recorded, blob.reclaim runs and quota falls.
    let report = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert!(!has_image_row(f.pool(), f.org_id, item_id, blob).await);
    assert_eq!(
        count_removed_audits(f.pool(), f.org_id, item_id, blob).await,
        1
    );

    let reclaim = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(BLOB_RECLAIM_JOB),
        BLOB_RECLAIM_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();
    assert_eq!(reclaim.succeeded, 1);
    assert!(!has_blob_row(f.pool(), f.org_id, blob).await);
    assert_eq!(ws.get_storage(&ws_caller).await.unwrap().used_bytes, 0);

    f.finish().await;
}

#[tokio::test]
async fn cleanup_failed_as_unknown_kind_runs_again_after_the_grace_period() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "RCV", "company").await;
    let item = f.new_item(&owner, "Draft", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob = f.seed_ready_png(owner.user_id, 1_000).await;
    register_image(
        f.pool(),
        &owner,
        item_id,
        blob,
        ImageSize {
            width: 32,
            height: 24,
        },
        10_000_000,
        100_000,
        &quota_contributors(),
    )
    .await
    .unwrap();

    // A server that does not know the kind runs the due job.
    move_jobs_due_now(f.pool(), f.org_id, WORK_IMAGE_CLEANUP_JOB).await;
    let unknown = run_due_jobs_for_org(
        f.pool(),
        &JobRegistry::new(),
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(unknown.processed, 1);
    let aged = sqlx::query(
        "UPDATE scheduled_jobs
         SET created_at = now() - interval '8 days', updated_at = now() - interval '1 day'
         WHERE org_id = $1 AND kind = $2 AND status = 'failed'
           AND last_error LIKE 'unknown job kind: %'",
    )
    .bind(f.org_id)
    .bind(WORK_IMAGE_CLEANUP_JOB)
    .execute(f.pool())
    .await
    .unwrap();
    assert_eq!(aged.rows_affected(), 1);
    assert!(has_image_row(f.pool(), f.org_id, item_id, blob).await);

    let (_shutdown, rx) = watch::channel(false);
    let recovered = recover_failed_jobs(f.pool(), &cleanup_and_reclaim_registry(100_000), &rx)
        .await
        .unwrap();
    assert_eq!(recovered.succeeded, 1);
    assert!(!has_image_row(f.pool(), f.org_id, item_id, blob).await);

    f.finish().await;
}

#[tokio::test]
async fn create_saved_removed_put_back_uppercase_acceptance_and_bulk_edit() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "CLN2", "company").await;
    let contributors = quota_contributors();

    let b_saved = f.seed_ready_png(owner.user_id, 100).await;
    let b_removed = f.seed_ready_png(owner.user_id, 100).await;
    let b_put_back = f.seed_ready_png(owner.user_id, 100).await;
    let b_acc = f.seed_ready_png(owner.user_id, 100).await;
    let b_bulk = f.seed_ready_png(owner.user_id, 100).await;
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    let item = create_item_with_images(
        f.pool(),
        &owner,
        &Uuid::now_v7().to_string(),
        NewWorkItem {
            title: "With images".to_owned(),
            type_key: "task".to_owned(),
            project_id: Some(proj.to_string()),
            team_id: None,
            parent_id: None,
            assignee_id: None,
            priority: "medium".to_owned(),
            start_on: None,
            due_on: None,
            publish_on: None,
            product_ids: Vec::new(),
            feature_ids: Vec::new(),
            field_values: Map::new(),
            description: format!(
                "![s](/v1/blobs/{b_saved}) ![r](/v1/blobs/{b_removed}) ![p](/v1/blobs/{b_put_back}) ![k](/v1/blobs/{b_bulk})"
            ),
            acceptance: format!("See /v1/blobs/{b_acc}"),
            labels: Vec::new(),
            checklist: Vec::new(),
            image_blob_ids: vec![
                b_saved.to_string(),
                b_removed.to_string(),
                b_put_back.to_string(),
                b_acc.to_string(),
                b_bulk.to_string(),
            ],
        },
        &[
            (b_saved, size),
            (b_removed, size),
            (b_put_back, size),
            (b_acc, size),
            (b_bulk, size),
        ],
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    let item_id = Uuid::parse_str(&item.id).unwrap();

    // Every registration in create_item_with_images scheduled a cleanup job.
    for blob in [b_saved, b_removed, b_put_back, b_acc, b_bulk] {
        assert_eq!(
            count_cleanup_jobs(f.pool(), f.org_id, item_id, blob).await,
            1
        );
    }

    let reg = cleanup_and_reclaim_registry(u64::MAX);
    // Run the initial registration jobs: all 5 are named, so all 5 stay.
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
    for blob in [b_saved, b_removed, b_put_back, b_acc, b_bulk] {
        assert!(has_image_row(f.pool(), f.org_id, item_id, blob).await);
    }

    // Patch removes b_removed and b_put_back from description and b_acc from acceptance.
    let patched = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                description: Some(format!(
                    "![s](/v1/blobs/{b_saved}) ![k](/v1/blobs/{b_bulk})"
                )),
                acceptance: Some("plain text".to_owned()),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(
        count_cleanup_jobs(f.pool(), f.org_id, item_id, b_removed).await,
        2
    );
    assert_eq!(
        count_cleanup_jobs(f.pool(), f.org_id, item_id, b_put_back).await,
        2
    );
    assert_eq!(
        count_cleanup_jobs(f.pool(), f.org_id, item_id, b_acc).await,
        2
    );
    assert_eq!(
        count_cleanup_jobs(f.pool(), f.org_id, item_id, b_saved).await,
        1
    );

    // Put b_put_back back in UPPER CASE before the cleanup jobs run.
    let upper = b_put_back.to_string().to_ascii_uppercase();
    let restored = patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: patched.version,
            changes: WorkItemChanges {
                description: Some(format!(
                    "![s](/v1/blobs/{b_saved}) ![p](/v1/blobs/{upper}) ![k](/v1/blobs/{b_bulk})"
                )),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    // Bulk edit removes b_bulk from description.
    bulk_edit_items(
        f.pool(),
        &owner,
        None,
        BulkEditWorkItems {
            targets: vec![BulkEditTarget {
                id: item.id.clone(),
                expected_version: restored.version,
            }],
            changes: WorkItemChanges {
                description: Some(format!("![s](/v1/blobs/{b_saved}) ![p](/v1/blobs/{upper})")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(
        count_cleanup_jobs(f.pool(), f.org_id, item_id, b_bulk).await,
        2
    );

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

    assert!(has_image_row(f.pool(), f.org_id, item_id, b_saved).await);
    assert!(
        has_image_row(f.pool(), f.org_id, item_id, b_put_back).await,
        "uppercase UUID put back before cleanup must stay"
    );
    assert!(
        !has_image_row(f.pool(), f.org_id, item_id, b_removed).await,
        "removed from description must go"
    );
    assert!(
        !has_image_row(f.pool(), f.org_id, item_id, b_acc).await,
        "removed from acceptance must go"
    );
    assert!(
        !has_image_row(f.pool(), f.org_id, item_id, b_bulk).await,
        "removed via bulk_edit_items must go"
    );

    f.finish().await;
}

#[tokio::test]
async fn comment_body_and_attachment_ids_keep_image_until_comment_deleted() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "CMT", "company").await;
    let item = f.new_item(&owner, "Comments", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    let b_body = f.seed_ready_png(owner.user_id, 50).await;
    let b_att = f.seed_ready_png(owner.user_id, 50).await;
    for b in [b_body, b_att] {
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

    let comment = create_comment(
        f.pool(),
        &owner,
        item_id,
        None,
        NewWorkComment {
            body: format!(
                "Look at /v1/blobs/{}",
                b_body.to_string().to_ascii_uppercase()
            ),
            reply_to_id: None,
            attachment_ids: vec![b_att.to_string()],
            mention_ids: Vec::new(),
        },
    )
    .await
    .unwrap();
    let comment_id = Uuid::parse_str(&comment.id).unwrap();

    let reg = cleanup_and_reclaim_registry(u64::MAX);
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
    assert!(has_image_row(f.pool(), f.org_id, item_id, b_body).await);
    assert!(has_image_row(f.pool(), f.org_id, item_id, b_att).await);

    // Delete the comment directly (no delete-comment API exists yet) and run cleanup again.
    let mut tx = f.pool().begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(f.org_id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM work_history WHERE org_id = $1 AND comment_id = $2")
        .bind(f.org_id)
        .bind(comment_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM work_comments WHERE org_id = $1 AND id = $2")
        .bind(f.org_id)
        .bind(comment_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    enqueue_cleanup_due_now(f.pool(), f.org_id, item_id, b_body).await;
    enqueue_cleanup_due_now(f.pool(), f.org_id, item_id, b_att).await;
    run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        0,
        10,
    )
    .await
    .unwrap();
    assert!(!has_image_row(f.pool(), f.org_id, item_id, b_body).await);
    assert!(!has_image_row(f.pool(), f.org_id, item_id, b_att).await);

    f.finish().await;
}

#[tokio::test]
async fn shared_blob_other_org_archived_missing_and_repeated_jobs_are_safe() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "SHR", "company").await;
    let item1 = f.new_item(&owner, "Used", Some(proj), None).await;
    let item2 = f.new_item(&owner, "Unused", Some(proj), None).await;
    let archived = f.new_item(&owner, "Archived", Some(proj), None).await;
    let item1_id = Uuid::parse_str(&item1.id).unwrap();
    let item2_id = Uuid::parse_str(&item2.id).unwrap();
    let archived_id = Uuid::parse_str(&archived.id).unwrap();
    let contributors = quota_contributors();
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    let shared_blob = f.seed_ready_png(owner.user_id, 500).await;
    let archived_blob = f.seed_ready_png(owner.user_id, 500).await;
    register_image(
        f.pool(),
        &owner,
        item1_id,
        shared_blob,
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
        item2_id,
        shared_blob,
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
        archived_id,
        archived_blob,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();

    patch_item(
        f.pool(),
        &owner,
        item1_id,
        PatchWorkItem {
            expected_version: item1.version,
            changes: WorkItemChanges {
                description: Some(format!("![keep](/v1/blobs/{shared_blob})")),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    patch_item(
        f.pool(),
        &owner,
        archived_id,
        PatchWorkItem {
            expected_version: archived.version,
            changes: WorkItemChanges {
                is_archived: Some(true),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    // Another organization with its own unused image must stay completely untouched.
    let other_org = Uuid::now_v7();
    let other_user = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Other Org')")
        .bind(other_org)
        .execute(f.pool())
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status)
         VALUES ($1, 'Other', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(other_user)
    .execute(f.pool())
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner')")
        .bind(Uuid::now_v7())
        .bind(other_org)
        .bind(other_user)
        .execute(f.pool())
        .await
        .unwrap();
    let other_caller = achilles_contacts::Caller {
        user_id: other_user,
        org_id: other_org,
        role: OrgRole::Owner,
        request_id: None,
    };
    let other_item = f.new_item(&other_caller, "Other item", None, None).await;
    let other_item_id = Uuid::parse_str(&other_item.id).unwrap();
    let other_blob = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (
            id, org_id, uploaded_by, filename, content_type, detected_type,
            size, sha256, status, storage_key, uploaded_at, expires_at
         ) VALUES ($1, $2, $3, 'x.png', 'image/png', 'image/png', 100, decode(repeat('bb', 32), 'hex'), 'ready', $4, now(), now() + interval '1 day')",
    )
    .bind(other_blob)
    .bind(other_org)
    .bind(other_user)
    .bind(format!("orgs/{other_org}/blobs/{other_blob}"))
    .execute(f.pool())
    .await
    .unwrap();
    register_image(
        f.pool(),
        &other_caller,
        other_item_id,
        other_blob,
        size,
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();

    // Enqueue a duplicate job for item2 and a job for a missing item.
    enqueue_cleanup_due_now(f.pool(), f.org_id, item2_id, shared_blob).await;
    enqueue_cleanup_due_now(f.pool(), f.org_id, Uuid::now_v7(), shared_blob).await;

    let reg = cleanup_and_reclaim_registry(u64::MAX);
    let report = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        WORK_IMAGE_CLEANUP_GRACE_SECS + 60,
        20,
    )
    .await
    .unwrap();
    assert_eq!(report.failed, 0);

    // Only item2's row and the archived item's unused row go; item1 keeps shared_blob,
    // blobs row survives reclaim, and other org stays.
    assert!(has_image_row(f.pool(), f.org_id, item1_id, shared_blob).await);
    assert!(!has_image_row(f.pool(), f.org_id, item2_id, shared_blob).await);
    assert_eq!(
        count_removed_audits(f.pool(), f.org_id, item2_id, shared_blob).await,
        1
    );
    assert!(!has_image_row(f.pool(), f.org_id, archived_id, archived_blob).await);
    assert!(has_image_row(f.pool(), other_org, other_item_id, other_blob).await);

    run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(BLOB_RECLAIM_JOB),
        BLOB_RECLAIM_GRACE_SECS + 60,
        10,
    )
    .await
    .unwrap();
    assert!(has_blob_row(f.pool(), f.org_id, shared_blob).await);

    // Run cleanup one more time for the already-deleted row: harmless.
    enqueue_cleanup_due_now(f.pool(), f.org_id, item2_id, shared_blob).await;
    let repeat = run_due_jobs_for_org(
        f.pool(),
        &reg,
        f.org_id,
        Some(WORK_IMAGE_CLEANUP_JOB),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(repeat.succeeded, 1);
    assert_eq!(
        count_removed_audits(f.pool(), f.org_id, item2_id, shared_blob).await,
        1
    );

    f.finish().await;
}

#[tokio::test]
async fn concurrent_patch_adding_image_race_never_loses_image_in_20_rounds() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "RAC", "company").await;
    let contributors = quota_contributors();
    let reg = Arc::new(cleanup_and_reclaim_registry(u64::MAX));
    let size = ImageSize {
        width: 10,
        height: 10,
    };

    for round in 0..20 {
        let item = f
            .new_item(&owner, &format!("Race {round}"), Some(proj), None)
            .await;
        let item_id = Uuid::parse_str(&item.id).unwrap();
        let blob = f.seed_ready_png(owner.user_id, 64).await;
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
        move_jobs_due_now(f.pool(), f.org_id, WORK_IMAGE_CLEANUP_JOB).await;

        // Connection 1 writes the image address into description and holds the task row lock.
        let mut patch_tx = f.pool().begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(f.org_id.to_string())
            .execute(&mut *patch_tx)
            .await
            .unwrap();
        sqlx::query("UPDATE tasks SET description = $3 WHERE org_id = $1 AND id = $2")
            .bind(f.org_id)
            .bind(item_id)
            .bind(format!("![race](/v1/blobs/{blob})"))
            .execute(&mut *patch_tx)
            .await
            .unwrap();

        // Connection 2 runs the due work.image_cleanup job concurrently.
        let pool = f.pool().clone();
        let job_reg = Arc::clone(&reg);
        let mut job_task = tokio::spawn(async move { run_due_job(&pool, job_reg.as_ref()).await });

        // Wait until the job blocks on the row lock (or returns early if locking is broken).
        let mut finished_early = None;
        for _ in 0..20 {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                     SELECT 1 FROM pg_stat_activity
                     WHERE datname = current_database()
                       AND wait_event_type = 'Lock'
                       AND query LIKE '%FROM tasks%'
                 )",
            )
            .fetch_one(f.pool())
            .await
            .unwrap();
            if waiting {
                break;
            }
            tokio::select! {
                res = &mut job_task => {
                    finished_early = Some(res);
                    break;
                }
                () = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
        }

        patch_tx.commit().await.unwrap();
        let outcome = match finished_early {
            Some(res) => res.unwrap().unwrap(),
            None => job_task.await.unwrap().unwrap(),
        };
        assert_eq!(outcome, Some(JobOutcome::Succeeded), "round {round}");
        assert!(
            has_image_row(f.pool(), f.org_id, item_id, blob).await,
            "round {round}: description names a removed image"
        );
    }

    f.finish().await;
}
