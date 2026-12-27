#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Images (reclaim, quota, cap), notifications (all kinds, grouping, unassign-before-read,
//! visibility fail-closed), and guest mention candidates / validation.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_blobs::{
    BLOB_RECLAIM_JOB, BlobReclaimHandler, blob_still_referenced, schedule_blob_reclaim,
};
use achilles_core::error_codes::ErrorCode;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_notify::{TargetRef, Viewer};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_server::notifications::work_source_for_test;
use achilles_server::storage_boot::{quota_contributors, workspace_hooks};
use achilles_tasks::items::collab::{create_comment, replace_watchers};
use achilles_tasks::items::images::{ImageSize, register_image};
use achilles_tasks::items::mentions::{MentionCandidatesQuery, list_mention_candidates};
use achilles_tasks::items::mutations::{patch_item, transition_item};
use achilles_tasks::items::types::{
    NewWorkComment, PatchWorkItem, ReplaceWatchers, TransitionWorkItem, WorkItemChanges,
};
use achilles_tasks::resources::ResourceRef;
use achilles_tasks::resources::captures::{CaptureDraft, CaptureInput, capture};
use achilles_workspace::storage::PgBlobQuotaGuard;
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use serde_json::Map;
use uuid::Uuid;

use crate::support::Fixture;

#[tokio::test]
async fn work_images_keep_blob_on_reclaim_count_once_in_quota_and_cap_at_100() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "IMG", "company").await;
    let item1 = f.new_item(&owner, "One", Some(proj), None).await;
    let item2 = f.new_item(&owner, "Two", Some(proj), None).await;
    let item1_id = Uuid::parse_str(&item1.id).unwrap();
    let item2_id = Uuid::parse_str(&item2.id).unwrap();

    let contributors = quota_contributors();
    let limit: u64 = 20_000;
    let hooks = workspace_hooks(limit, &contributors).unwrap();
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(f.pool().clone()));
    let ws = WorkspaceService::new(f.pool().clone(), perm, hooks);
    let ws_caller = WorkspaceCaller {
        user_id: owner.user_id,
        org_id: f.org_id,
        role: OrgRole::Owner,
        request_id: None,
    };

    let blob_size = 12_000;
    let blob1 = f.seed_ready_png(owner.user_id, blob_size).await;
    let reg1 = register_image(
        f.pool(),
        &owner,
        item1_id,
        blob1,
        ImageSize {
            width: 640,
            height: 480,
        },
        10_000_000,
        limit,
        &contributors,
    )
    .await
    .unwrap();
    assert!(reg1.created);

    // Registering the same blob on a second work item counts its bytes ONCE.
    let reg2 = register_image(
        f.pool(),
        &owner,
        item2_id,
        blob1,
        ImageSize {
            width: 640,
            height: 480,
        },
        10_000_000,
        limit,
        &contributors,
    )
    .await
    .unwrap();
    assert!(reg2.created);

    let storage = ws.get_storage(&ws_caller).await.unwrap();
    assert_eq!(storage.used_bytes, 12_000);

    // A second distinct blob that pushes used_bytes over `limit` is refused with quota error.
    let blob_big = f.seed_ready_png(owner.user_id, 9_000).await;
    let quota_err = register_image(
        f.pool(),
        &owner,
        item1_id,
        blob_big,
        ImageSize {
            width: 100,
            height: 100,
        },
        10_000_000,
        limit,
        &contributors,
    )
    .await
    .unwrap_err();
    assert_eq!(quota_err.code(), ErrorCode::WorkspaceStorageLimitReached);

    // Running blob.reclaim keeps blob1 because work_item_images holds a NO ACTION FK.
    let mut tx = f.pool().begin().await.unwrap();
    assert!(
        blob_still_referenced(&mut tx, f.org_id, blob1)
            .await
            .unwrap()
    );
    schedule_blob_reclaim(&mut tx, f.org_id, blob1)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let guard = Arc::new(PgBlobQuotaGuard::new(limit, contributors.clone()));
    let jobs = JobRegistry::new()
        .register(Arc::new(BlobReclaimHandler::new().with_quota_guard(guard)))
        .unwrap();
    let report = run_due_jobs_for_org(
        f.pool(),
        &jobs,
        f.org_id,
        Some(BLOB_RECLAIM_JOB),
        48 * 3600,
        10,
    )
    .await
    .unwrap();
    assert!(report.processed >= 1, "expected blob.reclaim job to run");

    let kept: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE id = $1)")
        .bind(blob1)
        .fetch_one(f.pool())
        .await
        .unwrap();
    assert!(
        kept,
        "blob.reclaim must keep a blob referenced by work_item_images"
    );

    // 100-image cap: seed 99 more blobs on item1 (total 100), then the 101st fails with 409.
    for _ in 0..99 {
        let b = f.seed_ready_png(owner.user_id, 10).await;
        register_image(
            f.pool(),
            &owner,
            item1_id,
            b,
            ImageSize {
                width: 10,
                height: 10,
            },
            10_000_000,
            u64::MAX,
            &contributors,
        )
        .await
        .unwrap();
    }
    let blob_101 = f.seed_ready_png(owner.user_id, 10).await;
    let cap_err = register_image(
        f.pool(),
        &owner,
        item1_id,
        blob_101,
        ImageSize {
            width: 10,
            height: 10,
        },
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap_err();
    assert_eq!(cap_err.code(), ErrorCode::Conflict);

    // Re-registering an already-present image on a full (100-image) item still returns 200.
    let replay = register_image(
        f.pool(),
        &owner,
        item1_id,
        blob1,
        ImageSize {
            width: 640,
            height: 480,
        },
        10_000_000,
        u64::MAX,
        &contributors,
    )
    .await
    .unwrap();
    assert!(!replay.created);

    f.finish().await;
}

#[tokio::test]
async fn notifications_cover_all_kinds_grouping_unassign_before_read_and_visibility() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Member", OrgRole::Member).await;
    let watcher = f.add_user("Watcher", OrgRole::Member).await;
    let mentioned = f.add_user("Mentioned", OrgRole::Member).await;
    let proj = f.create_project(&owner, "NTF", "company").await;

    // Unassign-before-read: assign to member, then unassign BEFORE draining the outbox.
    let transient = f
        .new_item(&owner, "Transient", Some(proj), Some(member.user_id))
        .await;
    let transient_id = Uuid::parse_str(&transient.id).unwrap();
    patch_item(
        f.pool(),
        &owner,
        transient_id,
        PatchWorkItem {
            expected_version: transient.version,
            changes: WorkItemChanges {
                assignee_id: Some(None),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    f.drain().await;
    assert!(
        f.inbox(&member).await.is_empty(),
        "unassigned before event read must not notify"
    );

    // Capture assigned to another person emits work_assigned.
    let cap = capture(
        f.pool(),
        &owner,
        &Uuid::now_v7().to_string(),
        CaptureInput {
            capture_id: Uuid::now_v7().to_string(),
            source: ResourceRef {
                source_module: "chat".to_owned(),
                resource_type: "message".to_owned(),
                resource_id: Uuid::now_v7().to_string(),
                part_type: None,
                part_id: None,
                revision_id: None,
            },
            target_kind: "work_item".to_owned(),
            draft: CaptureDraft {
                title: "Captured work".to_owned(),
                type_key: "task".to_owned(),
                project_id: Some(proj.to_string()),
                team_id: None,
                parent_id: None,
                assignee_id: Some(member.user_id.to_string()),
                priority: "medium".to_owned(),
                start_on: None,
                due_on: None,
                publish_on: None,
                description: String::new(),
                acceptance: String::new(),
                product_ids: Vec::new(),
                feature_ids: Vec::new(),
                labels: Vec::new(),
                field_values: Map::new(),
            },
        },
    )
    .await
    .unwrap();
    let item_id = Uuid::parse_str(&cap.result.target_id).unwrap();
    f.drain().await;
    let assigned_inbox = f.inbox(&member).await;
    assert_eq!(assigned_inbox.len(), 1);
    assert_eq!(assigned_inbox[0].kind, "work_assigned");
    assert_eq!(
        assigned_inbox[0].preview.as_deref(),
        Some(format!("{} Captured work", cap.result.key).as_str())
    );

    // Add watcher, then post two comments: first mentions `mentioned` + `member`, second plain.
    replace_watchers(
        f.pool(),
        &owner,
        item_id,
        ReplaceWatchers {
            user_ids: vec![watcher.user_id.to_string()],
        },
    )
    .await
    .unwrap();
    create_comment(
        f.pool(),
        &owner,
        item_id,
        None,
        NewWorkComment {
            body: "First note".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: vec![mentioned.user_id.to_string(), member.user_id.to_string()],
        },
    )
    .await
    .unwrap();
    create_comment(
        f.pool(),
        &owner,
        item_id,
        None,
        NewWorkComment {
            body: "Second note".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: Vec::new(),
        },
    )
    .await
    .unwrap();
    f.drain().await;

    let watcher_rows = f.inbox(&watcher).await;
    let wc = watcher_rows
        .iter()
        .find(|n| n.kind == "work_comment")
        .unwrap();
    assert_eq!(wc.count, 2, "two comments must group while unread");
    assert_eq!(
        wc.preview.as_deref(),
        Some(format!("{}: Second note", cap.result.key).as_str())
    );
    let member_rows = f.inbox(&member).await;
    assert_eq!(
        member_rows
            .iter()
            .filter(|n| n.kind == "work_mention")
            .count(),
        1
    );
    assert_eq!(
        member_rows
            .iter()
            .find(|n| n.kind == "work_comment")
            .unwrap()
            .count,
        1
    );
    let mentioned_rows = f.inbox(&mentioned).await;
    assert_eq!(mentioned_rows.len(), 1);
    assert_eq!(mentioned_rows[0].kind, "work_mention");

    // Two status transitions group per item with rising group_seq and label previews.
    let t1 = transition_item(
        f.pool(),
        &member,
        item_id,
        None,
        TransitionWorkItem {
            expected_version: 1,
            category: "in_progress".to_owned(),
            reason: None,
        },
    )
    .await
    .unwrap();
    transition_item(
        f.pool(),
        &member,
        item_id,
        None,
        TransitionWorkItem {
            expected_version: t1.version,
            category: "in_review".to_owned(),
            reason: None,
        },
    )
    .await
    .unwrap();
    f.drain().await;

    for person in [&owner, &watcher] {
        let rows = f.inbox(person).await;
        let ws_row = rows.iter().find(|n| n.kind == "work_status").unwrap();
        assert_eq!(ws_row.count, 2);
        assert_eq!(
            ws_row.preview.as_deref(),
            Some(format!("{} Captured work: In review", cap.result.key).as_str())
        );
    }
    assert!(
        !f.inbox(&member)
            .await
            .iter()
            .any(|n| n.kind == "work_status"),
        "actor must never receive their own status notification"
    );

    // Visibility error fails closed (Err, never true).
    let closed_pool = f.pool().clone();
    let broken_source = work_source_for_test(closed_pool.clone());
    closed_pool.close().await;
    let vis_err = broken_source
        .visible(
            &Viewer {
                org_id: f.org_id,
                user_id: member.user_id,
                is_guest: false,
            },
            &[TargetRef {
                target_type: "work_item".to_owned(),
                id: item_id,
                parent_id: None,
            }],
        )
        .await;
    assert!(
        vis_err.is_err(),
        "failed lookup must return Err, never true"
    );

    f.finish().await;
}

#[tokio::test]
async fn guest_mention_candidates_and_mention_validation_enforce_scope() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let reporter = f.add_user("Alice Reporter", OrgRole::Member).await;
    let assignee = f.add_user("Bob_Assignee", OrgRole::Member).await;
    let watcher = f.add_user("Cara%Watcher", OrgRole::Member).await;
    let commenter = f.add_user("Dan Commenter", OrgRole::Member).await;
    let bystander = f.add_user("Eve Bystander", OrgRole::Member).await;
    let outsider = f.add_user("Frank Outsider", OrgRole::Member).await;
    let inactive = f.add_user("Grace Inactive", OrgRole::Member).await;
    let guest = f.add_user("Hank Guest", OrgRole::Guest).await;

    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(f.org_id)
        .bind(inactive.user_id)
        .execute(f.pool())
        .await
        .unwrap();

    let proj = f.create_project(&owner, "MNT", "private").await;
    for person in [
        &reporter, &assignee, &watcher, &commenter, &bystander, &inactive, &guest,
    ] {
        f.add_project_member(proj, person.user_id).await;
    }

    let item = f
        .new_item(&reporter, "Discuss", Some(proj), Some(assignee.user_id))
        .await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

    replace_watchers(
        f.pool(),
        &reporter,
        item_id,
        ReplaceWatchers {
            user_ids: vec![watcher.user_id.to_string()],
        },
    )
    .await
    .unwrap();
    create_comment(
        f.pool(),
        &commenter,
        item_id,
        None,
        NewWorkComment {
            body: "Hi".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: Vec::new(),
        },
    )
    .await
    .unwrap();

    // Guest caller sees ONLY assignee, reporter, watchers, and commenters.
    let guest_page = list_mention_candidates(
        f.pool(),
        &guest,
        item_id,
        MentionCandidatesQuery {
            q: None,
            limit: 50,
            cursor: None,
        },
    )
    .await
    .unwrap();
    let guest_ids: Vec<String> = guest_page.data.iter().map(|c| c.id.clone()).collect();
    assert_eq!(
        guest_ids,
        vec![
            reporter.user_id.to_string(),
            assignee.user_id.to_string(),
            watcher.user_id.to_string(),
            commenter.user_id.to_string(),
        ]
    );

    // LIKE wildcards `%` and `_` in `q` are escaped literally.
    let pct = list_mention_candidates(
        f.pool(),
        &reporter,
        item_id,
        MentionCandidatesQuery {
            q: Some("%".to_owned()),
            limit: 50,
            cursor: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        pct.data.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        vec![watcher.user_id.to_string().as_str()]
    );

    // Paging with limit = 2 visits every candidate once without outsider or inactive.
    let mut paged = Vec::new();
    let mut cursor = None;
    loop {
        let page = list_mention_candidates(
            f.pool(),
            &reporter,
            item_id,
            MentionCandidatesQuery {
                q: None,
                limit: 2,
                cursor,
            },
        )
        .await
        .unwrap();
        paged.extend(page.data);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    let paged_ids: Vec<String> = paged.iter().map(|c| c.id.clone()).collect();
    assert!(paged_ids.contains(&bystander.user_id.to_string()));
    assert!(paged_ids.contains(&guest.user_id.to_string()));
    assert!(!paged_ids.contains(&reporter.user_id.to_string()));
    assert!(!paged_ids.contains(&outsider.user_id.to_string()));
    assert!(!paged_ids.contains(&inactive.user_id.to_string()));
    assert!(
        paged
            .iter()
            .find(|c| c.id == guest.user_id.to_string())
            .unwrap()
            .is_guest
    );

    // Mention validation gives one identical message for outsider, inactive, and unknown UUID.
    let mut messages = Vec::new();
    for bad in [outsider.user_id, inactive.user_id, Uuid::now_v7()] {
        let err = create_comment(
            f.pool(),
            &reporter,
            item_id,
            None,
            NewWorkComment {
                body: "Ping".to_owned(),
                reply_to_id: None,
                attachment_ids: Vec::new(),
                mention_ids: vec![bad.to_string()],
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code(), ErrorCode::InvalidRequest);
        let fe = err.field_errors().first().unwrap();
        assert_eq!(fe.field, "/mentionIds");
        messages.push(fe.message.clone());
    }
    assert_eq!(messages[0], messages[1]);
    assert_eq!(messages[1], messages[2]);

    // >50 mentions returns 400 on /mentionIds.
    let too_many: Vec<String> = (0..51).map(|_| assignee.user_id.to_string()).collect();
    let err = create_comment(
        f.pool(),
        &reporter,
        item_id,
        None,
        NewWorkComment {
            body: "Too many".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: too_many,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), ErrorCode::InvalidRequest);
    assert_eq!(err.field_errors().first().unwrap().field, "/mentionIds");

    f.finish().await;
}
