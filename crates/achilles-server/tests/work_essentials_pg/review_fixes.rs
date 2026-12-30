#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL tests for round-2 review fixes (items 1-7).

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::error_codes::ErrorCode;
use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_notify::NotificationTarget;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_server::storage_boot::{quota_contributors, workspace_hooks};
use achilles_tasks::items::collab::{create_comment, replace_watchers};
use achilles_tasks::items::images::{ImageSize, WorkQuotaContributor, register_image};
use achilles_tasks::items::mutations::{bulk_edit_items, patch_item};
use achilles_tasks::items::query::get_item;
use achilles_tasks::items::types::{
    BulkEditTarget, BulkEditWorkItems, NewWorkComment, PatchWorkItem, ReplaceWatchers,
    WorkItemChanges,
};
use achilles_tasks::resources::ResourceRef;
use achilles_tasks::resources::captures::{CaptureDraft, CaptureInput, capture};
use achilles_tasks::resources::context_docs::{ContextKind, can_manage_context_documents};
use achilles_tasks::resources::links::item_link_meta;
use achilles_tasks::resources::projections::{
    BaseWorkItemsQuery, base_work_items, parse_base_fields,
};
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use serde_json::{Map, Value};
use sqlx::Connection as _;
use uuid::Uuid;

use crate::support::Fixture;

#[tokio::test]
async fn item1_capture_without_assignee_creates_unassigned_work() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "CAP", "company").await;

    let outcome = capture(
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
                title: "Captured without assignee".to_owned(),
                type_key: "task".to_owned(),
                project_id: Some(proj.to_string()),
                team_id: None,
                parent_id: None,
                assignee_id: None,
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

    let item_id = Uuid::parse_str(&outcome.result.target_id).unwrap();
    let detail = get_item(f.pool(), &owner, item_id).await.unwrap();
    assert_eq!(
        detail.assignee_id, None,
        "capture without assigneeId must create unassigned work"
    );

    f.drain().await;
    assert!(
        f.inbox(&owner).await.is_empty(),
        "unassigned capture must not emit a work_assigned notification"
    );
    f.finish().await;
}

#[tokio::test]
async fn item2_bulk_edit_assignment_sends_one_notification_and_skips_archived() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Member One", OrgRole::Member).await;
    let member2 = f.add_user("Member Two", OrgRole::Member).await;
    let member3 = f.add_user("Member Three", OrgRole::Member).await;
    let proj = f.create_project(&owner, "BLK", "company").await;

    let alpha = f.new_item(&owner, "Alpha", Some(proj), None).await;
    let beta = f.new_item(&owner, "Beta", Some(proj), None).await;
    let gamma = f.new_item(&owner, "Gamma", Some(proj), None).await;

    // Deliberately pass targets in reverse UUID order (gamma first) to verify request order wins.
    let bulk_key1 = Uuid::now_v7().to_string();
    let res = bulk_edit_items(
        f.pool(),
        &owner,
        Some(&bulk_key1),
        BulkEditWorkItems {
            targets: vec![
                BulkEditTarget {
                    id: gamma.id.clone(),
                    expected_version: gamma.version,
                },
                BulkEditTarget {
                    id: alpha.id.clone(),
                    expected_version: alpha.version,
                },
                BulkEditTarget {
                    id: beta.id.clone(),
                    expected_version: beta.version,
                },
            ],
            changes: WorkItemChanges {
                assignee_id: Some(Some(member.user_id.to_string())),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(res.items.len(), 3);

    // Outbox payload must contain only IDs, never item titles.
    let payloads: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox_events
         WHERE org_id = $1 AND event_type = 'work_item.assigned'",
    )
    .bind(f.org_id)
    .fetch_all(f.pool())
    .await
    .unwrap();
    assert_eq!(payloads.len(), 1, "one outbox event per recipient");
    let raw_payload = payloads[0].to_string();
    assert!(!raw_payload.contains("Alpha"));
    assert!(!raw_payload.contains("Beta"));
    assert!(!raw_payload.contains("Gamma"));

    f.drain().await;
    let inbox = f.inbox(&member).await;
    assert_eq!(inbox.len(), 1, "one bulk edit must send one notification");
    assert_eq!(inbox[0].kind, "work_assigned");
    assert_eq!(
        inbox[0].target,
        Some(NotificationTarget {
            target_type: "work_item".to_owned(),
            id: gamma.id.clone(),
            parent_id: None,
        })
    );
    assert_eq!(
        inbox[0].preview.as_deref(),
        Some(format!("{} Gamma and 2 more", gamma.key).as_str())
    );

    // Bulk edit where only 1 of 2 items actually changes assignee looks like a normal assignment.
    let already = f
        .new_item(
            &owner,
            "Already Assigned",
            Some(proj),
            Some(member2.user_id),
        )
        .await;
    f.drain().await;
    let fresh = f.new_item(&owner, "Fresh One", Some(proj), None).await;
    let bulk_key2 = Uuid::now_v7().to_string();
    let res = bulk_edit_items(
        f.pool(),
        &owner,
        Some(&bulk_key2),
        BulkEditWorkItems {
            targets: vec![
                BulkEditTarget {
                    id: already.id.clone(),
                    expected_version: already.version,
                },
                BulkEditTarget {
                    id: fresh.id.clone(),
                    expected_version: fresh.version,
                },
            ],
            changes: WorkItemChanges {
                assignee_id: Some(Some(member2.user_id.to_string())),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(res.items.len(), 2);
    f.drain().await;
    let m2_inbox = f.inbox(&member2).await;
    let fresh_notif = m2_inbox
        .iter()
        .find(|n| n.target.as_ref().is_some_and(|t| t.id == fresh.id))
        .expect("single newly-assigned item notification");
    assert_eq!(
        fresh_notif.preview.as_deref(),
        Some(format!("{} Fresh One", fresh.key).as_str())
    );

    // Archiving an item in the same bulk edit or patch must send NO work_assigned notification.
    let to_archive_bulk = f.new_item(&owner, "Archive Bulk", Some(proj), None).await;
    let bulk_key3 = Uuid::now_v7().to_string();
    bulk_edit_items(
        f.pool(),
        &owner,
        Some(&bulk_key3),
        BulkEditWorkItems {
            targets: vec![BulkEditTarget {
                id: to_archive_bulk.id.clone(),
                expected_version: to_archive_bulk.version,
            }],
            changes: WorkItemChanges {
                assignee_id: Some(Some(member3.user_id.to_string())),
                is_archived: Some(true),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    let to_archive_patch = f.new_item(&owner, "Archive Patch", Some(proj), None).await;
    patch_item(
        f.pool(),
        &owner,
        Uuid::parse_str(&to_archive_patch.id).unwrap(),
        PatchWorkItem {
            expected_version: to_archive_patch.version,
            changes: WorkItemChanges {
                assignee_id: Some(Some(member3.user_id.to_string())),
                is_archived: Some(true),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    f.drain().await;
    assert!(
        f.inbox(&member3).await.is_empty(),
        "items archived in the same change must send no work_assigned notification"
    );
    f.finish().await;
}

#[tokio::test]
async fn item3_guest_cannot_mention_hidden_bystander_and_error_is_indistinguishable() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let watcher = f.add_user("Watcher", OrgRole::Member).await;
    let commenter = f.add_user("Commenter", OrgRole::Member).await;
    let bystander = f.add_user("Hidden Bystander", OrgRole::Member).await;
    let guest = f.add_user("Assigned Guest", OrgRole::Guest).await;

    let proj = f.create_project(&owner, "MNT", "private").await;
    for uid in [
        watcher.user_id,
        commenter.user_id,
        bystander.user_id,
        guest.user_id,
    ] {
        f.add_project_member(proj, uid).await;
    }

    // Assign item to guest so guest has comment rights on the item.
    let item = f
        .new_item(
            &owner,
            "Guest scoped mentions",
            Some(proj),
            Some(guest.user_id),
        )
        .await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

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

    // Guest mentioning project bystander (not reporter/assignee/watcher/commenter) must be refused.
    let err_bystander = create_comment(
        f.pool(),
        &guest,
        item_id,
        None,
        NewWorkComment {
            body: "Probing bystander".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: vec![bystander.user_id.to_string()],
        },
    )
    .await
    .unwrap_err();
    let err_missing = create_comment(
        f.pool(),
        &guest,
        item_id,
        None,
        NewWorkComment {
            body: "Probing missing".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: vec![Uuid::now_v7().to_string()],
        },
    )
    .await
    .unwrap_err();

    assert_eq!(err_bystander.code(), ErrorCode::InvalidRequest);
    assert_eq!(err_missing.code(), ErrorCode::InvalidRequest);
    assert_eq!(
        err_bystander.public_message(),
        err_missing.public_message(),
        "refused hidden user and non-existent user must produce the same error"
    );
    assert_eq!(err_bystander.field_errors(), err_missing.field_errors());

    // Guest mentioning reporter, watcher, and commenter succeeds.
    let ok = create_comment(
        f.pool(),
        &guest,
        item_id,
        None,
        NewWorkComment {
            body: "Allowed mentions".to_owned(),
            reply_to_id: None,
            attachment_ids: Vec::new(),
            mention_ids: vec![
                owner.user_id.to_string(),
                watcher.user_id.to_string(),
                commenter.user_id.to_string(),
            ],
        },
    )
    .await
    .unwrap();
    assert_eq!(ok.mention_ids.len(), 3);
    f.finish().await;
}

#[tokio::test]
async fn item4_base_group_by_assignee_paginates_across_unassigned_group() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "GRP", "company").await;

    // Two unassigned items and one assigned item so the unassigned group has the largest count
    // and therefore ends page 1 when limit=1.
    f.new_item(&owner, "Unassigned 1", Some(proj), None).await;
    f.new_item(&owner, "Unassigned 2", Some(proj), None).await;
    f.new_item(&owner, "Assigned 1", Some(proj), Some(owner.user_id))
        .await;

    let page1 = base_work_items(
        f.pool(),
        &owner,
        BaseWorkItemsQuery {
            focus: None,
            search: None,
            fields: parse_base_fields(None).unwrap(),
            group_by: Some("assignee".to_owned()),
            limit: Some(1),
            cursor: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(page1.data.len(), 1);
    assert_eq!(page1.data[0]["assigneeId"], Value::Null);
    assert_eq!(page1.data[0]["count"], Value::from(2));
    let cursor = page1
        .next_cursor
        .expect("page ending on unassigned group must emit a nextCursor");
    assert!(
        !cursor.is_empty(),
        "nextCursor for unassigned group must be non-empty"
    );

    let page2 = base_work_items(
        f.pool(),
        &owner,
        BaseWorkItemsQuery {
            focus: None,
            search: None,
            fields: parse_base_fields(None).unwrap(),
            group_by: Some("assignee".to_owned()),
            limit: Some(1),
            cursor: Some(cursor),
        },
    )
    .await
    .unwrap();
    assert_eq!(page2.data.len(), 1);
    assert_eq!(
        page2.data[0]["assigneeId"],
        Value::String(owner.user_id.to_string())
    );
    assert_eq!(page2.data[0]["count"], Value::from(1));
    assert_eq!(page2.next_cursor, None);
    f.finish().await;
}

#[tokio::test]
async fn item5_quota_contributor_restores_setting_in_tx_and_leaks_nothing_to_pool() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "QTA", "company").await;
    let item = f.new_item(&owner, "With Image", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let blob_id = f.seed_ready_png(owner.user_id, 4_321).await;
    register_image(
        f.pool(),
        &owner,
        item_id,
        blob_id,
        ImageSize {
            width: 32,
            height: 32,
        },
        10_000_000,
        1_000_000,
        &[Arc::new(WorkQuotaContributor)],
    )
    .await
    .unwrap();

    // Case 1: inside a transaction without a prior achilles.work_org setting; nothing remains
    // set inside the transaction and nothing leaks to the pooled connection after commit.
    let mut conn = f.pool().acquire().await.unwrap();
    {
        let mut tx = conn.begin().await.unwrap();
        let used = WorkQuotaContributor
            .used_bytes(&mut tx, f.org_id)
            .await
            .unwrap();
        assert_eq!(used, 4_321);
        let after_in_tx: Option<String> =
            sqlx::query_scalar("SELECT nullif(current_setting('achilles.work_org', true), '')")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(
            after_in_tx, None,
            "achilles.work_org must not remain set inside a transaction when previously unset"
        );
        tx.commit().await.unwrap();
    }
    let after_commit: Option<String> =
        sqlx::query_scalar("SELECT nullif(current_setting('achilles.work_org', true), '')")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
    assert_eq!(
        after_commit, None,
        "achilles.work_org must not leak to the pooled connection after commit"
    );

    // Case 2: inside an outer transaction that already set achilles.work_org to another org.
    let other_org = Uuid::now_v7().to_string();
    {
        let mut tx = conn.begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(&other_org)
            .execute(&mut *tx)
            .await
            .unwrap();
        let used_inside = WorkQuotaContributor
            .used_bytes(&mut tx, f.org_id)
            .await
            .unwrap();
        assert_eq!(used_inside, 4_321);
        let after_inside: Option<String> =
            sqlx::query_scalar("SELECT current_setting('achilles.work_org', true)")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(
            after_inside.as_deref(),
            Some(other_org.as_str()),
            "achilles.work_org inside an outer transaction must be restored on success"
        );
        tx.rollback().await.unwrap();
    }
    let after_rollback: Option<String> =
        sqlx::query_scalar("SELECT nullif(current_setting('achilles.work_org', true), '')")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
    assert_eq!(
        after_rollback, None,
        "achilles.work_org must not leak to the pooled connection after rollback"
    );
    drop(conn);

    f.finish().await;
}

#[tokio::test]
async fn item5_get_storage_counts_work_item_images_in_request_transaction() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "STG", "company").await;
    let item = f.new_item(&owner, "Storage Image", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

    let contributors = quota_contributors();
    let limit: u64 = 1_000_000;
    let blob_id = f.seed_ready_png(owner.user_id, 4_321).await;
    register_image(
        f.pool(),
        &owner,
        item_id,
        blob_id,
        ImageSize {
            width: 32,
            height: 32,
        },
        10_000_000,
        limit,
        &contributors,
    )
    .await
    .unwrap();

    let hooks = workspace_hooks(limit, &contributors).unwrap();
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(f.pool().clone()));
    let ws = WorkspaceService::new(f.pool().clone(), Arc::clone(&perm), hooks);
    let ws_caller = WorkspaceCaller {
        user_id: owner.user_id,
        org_id: f.org_id,
        role: OrgRole::Owner,
        request_id: None,
    };

    // Real boot wiring: `get_storage` counts work item image bytes.
    let storage = ws.get_storage(&ws_caller).await.unwrap();
    assert_eq!(storage.used_bytes, 4_321);
    assert_eq!(storage.active_bytes, 0);
    assert_eq!(storage.trash_bytes, 0);

    // Also prove `get_storage` runs contributors inside a bounded request transaction even when
    // TEST_DATABASE_URL connects as a superuser (which bypasses RLS): on a bare connection a
    // transaction-local `set_config(..., true)` disappears before the next statement, and
    // `lock_timeout` is not `5s`.
    struct AssertRequestTxWorkContributor;
    impl StorageQuotaContributor<sqlx::PgConnection> for AssertRequestTxWorkContributor {
        fn name(&self) -> &'static str {
            "work_tx_probe"
        }

        fn used_bytes<'a>(
            &'a self,
            conn: &'a mut sqlx::PgConnection,
            org_id: Uuid,
        ) -> achilles_core::workspace_hooks::BoxFuture<
            'a,
            Result<u64, achilles_core::workspace_hooks::StorageHookError>,
        > {
            Box::pin(async move {
                let lock_timeout: String =
                    sqlx::query_scalar("SELECT current_setting('lock_timeout')")
                        .fetch_one(&mut *conn)
                        .await
                        .unwrap();
                assert_eq!(
                    lock_timeout, "5s",
                    "get_storage must open a bounded request transaction"
                );
                sqlx::query("SELECT set_config('achilles.tx_probe', 'active', true)")
                    .execute(&mut *conn)
                    .await
                    .unwrap();
                let probe: Option<String> = sqlx::query_scalar(
                    "SELECT nullif(current_setting('achilles.tx_probe', true), '')",
                )
                .fetch_one(&mut *conn)
                .await
                .unwrap();
                assert_eq!(
                    probe.as_deref(),
                    Some("active"),
                    "get_storage must run contributors inside a transaction so set_config(..., true) persists"
                );
                WorkQuotaContributor.used_bytes(conn, org_id).await
            })
        }
    }

    let probe_contributors: achilles_workspace::storage::Contributors =
        Arc::from(vec![Arc::new(AssertRequestTxWorkContributor)
            as Arc<dyn StorageQuotaContributor<sqlx::PgConnection>>]);
    let probe_hooks = workspace_hooks(limit, &probe_contributors).unwrap();
    let probe_ws = WorkspaceService::new(f.pool().clone(), perm, probe_hooks);
    let probed = probe_ws.get_storage(&ws_caller).await.unwrap();
    assert_eq!(probed.used_bytes, 4_321);

    f.finish().await;
}

#[tokio::test]
async fn item6_can_manage_context_documents_takes_no_lock_and_propagates_db_errors() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Plain Member", OrgRole::Member).await;
    let proj = f.create_project(&owner, "LCK", "company").await;

    let prod_id = Uuid::now_v7();
    {
        let mut tx = f.pool().begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(f.org_id.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO products (id, org_id, name, owner_id, visibility)
             VALUES ($1, $2, 'Lock Product', $3, 'company')",
        )
        .bind(prod_id)
        .bind(f.org_id)
        .bind(owner.user_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    // Hold FOR UPDATE locks on both project and product rows in another transaction.
    let mut lock_tx = f.pool().begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(f.org_id.to_string())
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    let _: Uuid =
        sqlx::query_scalar("SELECT id FROM task_projects WHERE org_id = $1 AND id = $2 FOR UPDATE")
            .bind(f.org_id)
            .bind(proj)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();
    let _: Uuid =
        sqlx::query_scalar("SELECT id FROM products WHERE org_id = $1 AND id = $2 FOR UPDATE")
            .bind(f.org_id)
            .bind(prod_id)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();

    // can_manage_context_documents must NOT block on FOR UPDATE.
    let proj_ok = tokio::time::timeout(
        Duration::from_secs(2),
        can_manage_context_documents(f.pool(), &owner, ContextKind::Project, proj),
    )
    .await
    .expect("project capability check must not block on FOR UPDATE")
    .unwrap();
    assert!(proj_ok);

    let prod_ok = tokio::time::timeout(
        Duration::from_secs(2),
        can_manage_context_documents(f.pool(), &owner, ContextKind::Product, prod_id),
    )
    .await
    .expect("product capability check must not block on FOR UPDATE")
    .unwrap();
    assert!(prod_ok);

    let member_proj = can_manage_context_documents(f.pool(), &member, ContextKind::Project, proj)
        .await
        .unwrap();
    assert!(!member_proj);

    lock_tx.rollback().await.unwrap();

    // A database error must be propagated as Err, never swallowed as Ok(false).
    let closed_pool = f.pool().clone();
    closed_pool.close().await;
    let err = can_manage_context_documents(&closed_pool, &owner, ContextKind::Project, proj)
        .await
        .unwrap_err();
    assert_ne!(err.code(), ErrorCode::NotFound);

    f.finish().await;
}

#[tokio::test]
async fn item7_item_link_meta_reflects_archived_state() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "LNK", "company").await;
    let item = f.new_item(&owner, "Archivable", Some(proj), None).await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

    let active_meta = item_link_meta(f.pool(), &owner, item_id).await.unwrap();
    assert!(active_meta.can_detach_references);

    patch_item(
        f.pool(),
        &owner,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                is_archived: Some(true),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();

    let archived_meta = item_link_meta(f.pool(), &owner, item_id).await.unwrap();
    assert!(
        !archived_meta.can_detach_references,
        "archived work item must report can_detach_references = false"
    );
    f.finish().await;
}

#[tokio::test]
async fn projectless_assignee_can_unassign_self_and_others_cannot() {
    let f = Fixture::new().await;
    let reporter = f.add_user("Reporter", OrgRole::Member).await;
    let assignee = f.add_user("Assignee", OrgRole::Member).await;
    let bystander = f.add_user("Bystander", OrgRole::Member).await;

    let item = f
        .new_item(&reporter, "Solo work", None, Some(assignee.user_id))
        .await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

    // A member who is not the assignee cannot unassign or read the projectless item.
    let err = patch_item(
        f.pool(),
        &bystander,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                assignee_id: Some(None),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), ErrorCode::NotFound);

    // The assignee can unassign themselves from the projectless item.
    let updated = patch_item(
        f.pool(),
        &assignee,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                assignee_id: Some(None),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.assignee_id, None);
    assert_eq!(updated.version, item.version + 1);
    assert!(!updated.capabilities.can_edit);
    assert!(!updated.capabilities.can_comment);
    assert!(!updated.capabilities.can_transition);

    // DB persisted the unassignment.
    let row = get_item(f.pool(), &reporter, item_id).await.unwrap();
    assert_eq!(row.assignee_id, None);

    // Former assignee gains no read or write right after unassigning.
    let read_after = get_item(f.pool(), &assignee, item_id).await.unwrap_err();
    assert_eq!(read_after.code(), ErrorCode::NotFound);
    let patch_after = patch_item(
        f.pool(),
        &assignee,
        item_id,
        PatchWorkItem {
            expected_version: updated.version,
            changes: WorkItemChanges {
                title: Some("Should fail".to_owned()),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap_err();
    assert_eq!(patch_after.code(), ErrorCode::NotFound);

    f.finish().await;
}

#[tokio::test]
async fn projectless_assignee_can_hand_the_item_over() {
    let f = Fixture::new().await;
    let reporter = f.add_user("Reporter", OrgRole::Member).await;
    let assignee = f.add_user("Assignee", OrgRole::Member).await;
    let next = f.add_user("Next", OrgRole::Member).await;
    let item = f
        .new_item(&reporter, "Solo work", None, Some(assignee.user_id))
        .await;
    let item_id = Uuid::parse_str(&item.id).unwrap();

    let updated = patch_item(
        f.pool(),
        &assignee,
        item_id,
        PatchWorkItem {
            expected_version: item.version,
            changes: WorkItemChanges {
                assignee_id: Some(Some(next.user_id.to_string())),
                published_at: Some(Some("2027-01-04T08:30:00Z".to_owned())),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.assignee_id, Some(next.user_id.to_string()));
    assert_eq!(
        updated.published_at.as_deref(),
        Some("2027-01-04T08:30:00.000Z")
    );
    assert!(!updated.capabilities.can_edit);

    let row = get_item(f.pool(), &next, item_id).await.unwrap();
    assert_eq!(row.assignee_id, Some(next.user_id.to_string()));
    assert_eq!(row.published_at, updated.published_at);
    let after = get_item(f.pool(), &assignee, item_id).await.unwrap_err();
    assert_eq!(after.code(), ErrorCode::NotFound);

    f.finish().await;
}
