#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL tests for Work daily essentials (`--features pg-tests`):
//! concurrent ranking, equal ranks, cursor paging over long/equal ranks, NULL assignee across
//! every read path, image reclaim & org storage quota, every work notification kind including
//! unassign-before-read, and guest mention candidates.

#[path = "work_essentials_pg/assign_notify.rs"]
mod assign_notify;
#[path = "work_essentials_pg/image_cleanup.rs"]
mod image_cleanup;
#[path = "work_essentials_pg/image_cleanup_review.rs"]
mod image_cleanup_review;
#[path = "work_essentials_pg/images_notify.rs"]
mod images_notify;
#[path = "work_essentials_pg/review_fixes.rs"]
mod review_fixes;
#[path = "work_essentials_pg/support.rs"]
mod support;

use achilles_auth::OrgRole;
use achilles_core::error_codes::ErrorCode;
use achilles_tasks::items::collab::{add_checklist_entry, promote_checklist_entry};
use achilles_tasks::items::mutations::{bulk_edit_items, create_item, move_item, patch_item};
use achilles_tasks::items::query::get_item;
use achilles_tasks::items::rank::{RankWorkItem, rank_item};
use achilles_tasks::items::types::{
    BulkEditTarget, BulkEditWorkItems, MoveWorkItem, NewChecklistEntry, NewWorkItem, PatchWorkItem,
    PromoteChecklistRequest, WorkItemChanges,
};
use achilles_tasks::resources::projections::{
    BaseWorkItemsQuery, CalendarMarkersQuery, base_work_items, calendar_markers, parse_base_fields,
};
use serde_json::Map;
use uuid::Uuid;

use support::Fixture;

#[tokio::test]
async fn two_concurrent_moves_serialize_without_sharing_rank() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "RNK", "company").await;
    let a = f.new_item(&owner, "A", Some(proj), None).await;
    let b = f.new_item(&owner, "B", Some(proj), None).await;
    let c = f.new_item(&owner, "C", Some(proj), None).await;
    let d = f.new_item(&owner, "D", Some(proj), None).await;

    let a_id = Uuid::parse_str(&a.id).unwrap();
    let b_id = Uuid::parse_str(&b.id).unwrap();
    let c_id = Uuid::parse_str(&c.id).unwrap();
    let d_id = Uuid::parse_str(&d.id).unwrap();

    let (r1, r2) = tokio::join!(
        rank_item(
            f.pool(),
            &owner,
            c_id,
            RankWorkItem {
                before_id: None,
                after_id: Some(a.id.clone()),
            }
        ),
        rank_item(
            f.pool(),
            &owner,
            d_id,
            RankWorkItem {
                before_id: None,
                after_id: Some(a.id.clone()),
            }
        ),
    );
    r1.unwrap();
    r2.unwrap();

    let rc = f.rank_of(c_id).await;
    let rd = f.rank_of(d_id).await;
    let ra = f.rank_of(a_id).await;
    let rb = f.rank_of(b_id).await;
    assert_ne!(rc, rd, "concurrent moves must not take the same rank");

    let order = f.list_all_by_rank(&owner, proj, false, 10).await;
    assert_eq!(order[0], "A");
    assert_eq!(order[3], "B");
    assert!(
        (order[1] == "C" && order[2] == "D") || (order[1] == "D" && order[2] == "C"),
        "unexpected order {order:?} (ranks A={ra}, C={rc}, D={rd}, B={rb})"
    );
    assert_eq!(get_item(f.pool(), &owner, c_id).await.unwrap().version, 1);
    assert_eq!(get_item(f.pool(), &owner, d_id).await.unwrap().version, 1);

    let audit_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_logs WHERE org_id = $1 AND action = 'work.item_ranked'",
    )
    .bind(f.org_id)
    .fetch_one(f.pool())
    .await
    .unwrap();
    assert_eq!(audit_count, 2);

    f.finish().await;
}

#[tokio::test]
async fn equal_ranks_and_check_ordering_behave_deterministically() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let guest = f.add_user("Guest", OrgRole::Guest).await;
    let proj = f.create_project(&owner, "TIE", "private").await;
    f.add_project_member(proj, guest.user_id).await;

    let a = f.new_item(&owner, "A", Some(proj), None).await;
    let b = f.new_item(&owner, "B", Some(proj), None).await;
    let c = f.new_item(&owner, "C", Some(proj), None).await;
    let d = f.new_item(&owner, "D", Some(proj), None).await;
    let (a_id, b_id, c_id, d_id) = (
        Uuid::parse_str(&a.id).unwrap(),
        Uuid::parse_str(&b.id).unwrap(),
        Uuid::parse_str(&c.id).unwrap(),
        Uuid::parse_str(&d.id).unwrap(),
    );

    // Force A, B, C onto the exact same rank; D has a higher rank and larger UUID.
    for id in [a_id, b_id, c_id] {
        f.set_rank(id, "100").await;
    }
    f.set_rank(d_id, "200").await;

    // Move D before B: even though D.id > C.id, D must land strictly between A and B.
    rank_item(
        f.pool(),
        &owner,
        d_id,
        RankWorkItem {
            before_id: Some(b.id.clone()),
            after_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        f.list_all_by_rank(&owner, proj, false, 10).await,
        vec!["A", "D", "B", "C"]
    );
    assert_eq!(
        get_item(f.pool(), &owner, b_id).await.unwrap().updated_at,
        b.updated_at
    );

    // Guest can read A (member of private project) but cannot edit (not assigned) -> 403.
    let err = rank_item(
        f.pool(),
        &guest,
        a_id,
        RankWorkItem {
            before_id: Some(b.id.clone()),
            after_id: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), ErrorCode::PermissionDenied);

    // Archived item -> 409 conflict.
    patch_item(
        f.pool(),
        &owner,
        a_id,
        PatchWorkItem {
            expected_version: a.version,
            changes: WorkItemChanges {
                is_archived: Some(true),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    let err = rank_item(
        f.pool(),
        &owner,
        a_id,
        RankWorkItem {
            before_id: Some(b.id.clone()),
            after_id: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), ErrorCode::Conflict);

    f.finish().await;
}

#[tokio::test]
async fn cursor_paging_handles_many_equal_and_long_ranks() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let proj = f.create_project(&owner, "PAG", "company").await;

    let mut expected_asc = Vec::new();
    for i in -2..=2 {
        let title = format!("N{i}");
        let item = f.new_item(&owner, &title, Some(proj), None).await;
        f.set_rank(Uuid::parse_str(&item.id).unwrap(), &i.to_string())
            .await;
        expected_asc.push(title);
    }
    // 10 items sharing the exact same rank = 42 (UUIDv7 creation order breaks ties)
    for i in 0..10 {
        let title = format!("EQ{i:02}");
        let item = f.new_item(&owner, &title, Some(proj), None).await;
        f.set_rank(Uuid::parse_str(&item.id).unwrap(), "42").await;
        expected_asc.push(title);
    }
    // 10 items with 60-digit fractional precision (far beyond f64's ~16 digits)
    for i in 1..=10 {
        let title = format!("LONG{i:02}");
        let item = f.new_item(&owner, &title, Some(proj), None).await;
        let rank = format!("100.{}{i:02}", "0".repeat(58));
        f.set_rank(Uuid::parse_str(&item.id).unwrap(), &rank).await;
        expected_asc.push(title);
    }

    let asc = f.list_all_by_rank(&owner, proj, false, 3).await;
    assert_eq!(asc, expected_asc);

    let mut expected_desc = expected_asc;
    expected_desc.reverse();
    let desc = f.list_all_by_rank(&owner, proj, true, 3).await;
    assert_eq!(desc, expected_desc);

    f.finish().await;
}

#[tokio::test]
async fn null_assignee_works_in_every_read_and_write_path() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Member", OrgRole::Member).await;
    let other = f.add_user("Other", OrgRole::Member).await;
    let proj1 = f.create_project(&owner, "NUL", "company").await;
    let proj2 = f.create_project(&owner, "MOV", "company").await;

    // Personal unassigned item: readable by reporter and admin, NOT by another member.
    let personal = f.new_item(&member, "Personal open", None, None).await;
    let personal_id = Uuid::parse_str(&personal.id).unwrap();
    assert_eq!(personal.assignee_id, None);
    assert_eq!(
        get_item(f.pool(), &member, personal_id)
            .await
            .unwrap()
            .assignee_id,
        None
    );
    assert_eq!(
        get_item(f.pool(), &owner, personal_id)
            .await
            .unwrap()
            .assignee_id,
        None
    );
    assert_eq!(
        get_item(f.pool(), &other, personal_id)
            .await
            .unwrap_err()
            .code(),
        ErrorCode::NotFound
    );

    // Project unassigned item with dueOn for calendar markers & Base projections.
    let open = create_item(
        f.pool(),
        &member,
        &Uuid::now_v7().to_string(),
        NewWorkItem {
            title: "Project open".to_owned(),
            type_key: "task".to_owned(),
            project_id: Some(proj1.to_string()),
            team_id: None,
            parent_id: None,
            assignee_id: None,
            priority: "high".to_owned(),
            start_on: None,
            due_on: Some("2027-01-15".to_owned()),
            publish_on: None,
            product_ids: Vec::new(),
            feature_ids: Vec::new(),
            field_values: Map::new(),
            description: String::new(),
            acceptance: String::new(),
            labels: Vec::new(),
            checklist: Vec::new(),
            image_blob_ids: Vec::new(),
        },
    )
    .await
    .unwrap();
    let open_id = Uuid::parse_str(&open.id).unwrap();

    // Checklist promotion from unassigned parent creates an unassigned child.
    let entry = add_checklist_entry(
        f.pool(),
        &member,
        open_id,
        None,
        NewChecklistEntry {
            expected_version: open.version,
            text: "Subtask".to_owned(),
        },
    )
    .await
    .unwrap();
    let (created, child) = promote_checklist_entry(
        f.pool(),
        &member,
        open_id,
        Uuid::parse_str(&entry.id).unwrap(),
        None,
        PromoteChecklistRequest::default(),
    )
    .await
    .unwrap();
    assert!(created);
    assert_eq!(child.assignee_id, None);

    // Move standalone unassigned item across projects.
    let moved = move_item(
        f.pool(),
        &member,
        personal_id,
        None,
        MoveWorkItem {
            expected_version: personal.version,
            project_id: Some(proj2.to_string()),
            team_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(moved.assignee_id, None);
    assert_eq!(
        moved.project_id.as_deref(),
        Some(proj2.to_string().as_str())
    );

    // Calendar markers include unassigned items cleanly.
    let markers = calendar_markers(
        f.pool(),
        &member,
        CalendarMarkersQuery {
            personal: false,
            from_on: "2027-01-01".to_owned(),
            to_on: "2027-01-31".to_owned(),
            focus: None,
            limit: Some(50),
            cursor: None,
        },
    )
    .await
    .unwrap();
    assert!(markers.data.iter().any(|m| m.item_id == open.id));

    // Base projection flat rows return assigneeId: null; groupBy=assignee succeeds.
    let base_flat = base_work_items(
        f.pool(),
        &member,
        BaseWorkItemsQuery {
            focus: None,
            fields: parse_base_fields(Some("id,assigneeId")).unwrap(),
            group_by: None,
            search: None,
            limit: Some(50),
            cursor: None,
        },
    )
    .await
    .unwrap();
    let open_row = base_flat
        .data
        .iter()
        .find(|row| row["id"] == open.id)
        .unwrap();
    assert!(open_row["assigneeId"].is_null());

    let base_grouped = base_work_items(
        f.pool(),
        &member,
        BaseWorkItemsQuery {
            focus: None,
            fields: parse_base_fields(None).unwrap(),
            group_by: Some("assignee".to_owned()),
            search: None,
            limit: Some(50),
            cursor: None,
        },
    )
    .await
    .unwrap();
    assert!(base_grouped.data.iter().any(|g| g["assigneeId"].is_null()));

    // Bulk edit assigns then clears assigneeId with explicit null.
    let bulk_assigned = bulk_edit_items(
        f.pool(),
        &member,
        None,
        BulkEditWorkItems {
            targets: vec![BulkEditTarget {
                id: moved.id.clone(),
                expected_version: moved.version,
            }],
            changes: WorkItemChanges {
                assignee_id: Some(Some(other.user_id.to_string())),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(
        bulk_assigned.items[0].assignee_id.as_deref(),
        Some(other.user_id.to_string().as_str())
    );

    let bulk_cleared = bulk_edit_items(
        f.pool(),
        &member,
        None,
        BulkEditWorkItems {
            targets: vec![BulkEditTarget {
                id: moved.id.clone(),
                expected_version: bulk_assigned.items[0].version,
            }],
            changes: WorkItemChanges {
                assignee_id: Some(None),
                ..WorkItemChanges::default()
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(bulk_cleared.items[0].assignee_id, None);

    f.finish().await;
}
