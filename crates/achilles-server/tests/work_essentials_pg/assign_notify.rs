#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL tests for assignment notifications on checklist promotion, request fulfillment,
//! and metric observation follow-ups.

use achilles_auth::OrgRole;
use achilles_tasks::catalog::followups::{NewObservationFollowup, create_followup};
use achilles_tasks::catalog::metrics::{NewMetric, NewObservation, create_metric, record_observation};
use achilles_tasks::delivery::request_decisions::{DecideWorkRequest, decide_work_request};
use achilles_tasks::delivery::requests::{NewWorkRequest, create_work_request};
use achilles_tasks::items::collab::{add_checklist_entry, promote_checklist_entry};
use achilles_tasks::items::types::{NewChecklistEntry, PromoteChecklistRequest};
use uuid::Uuid;

use crate::support::Fixture;

#[tokio::test]
async fn promote_checklist_notifies_readable_other_assignee_only() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Member", OrgRole::Member).await;
    let removed = f.add_user("Removed", OrgRole::Member).await;
    let company = f.create_project(&owner, "PCK", "company").await;
    let private = f.create_project(&owner, "PRV", "private").await;
    f.add_project_member(private, removed.user_id).await;

    // 1. Assigned to another readable member -> notifies member.
    let parent_other = f
        .new_item(&owner, "Parent other", Some(company), Some(member.user_id))
        .await;
    let parent_other_id = Uuid::parse_str(&parent_other.id).unwrap();
    let entry_other = add_checklist_entry(
        f.pool(),
        &owner,
        parent_other_id,
        None,
        NewChecklistEntry {
            text: "Child task".to_owned(),
            expected_version: parent_other.version,
        },
    )
    .await
    .unwrap();
    let (_, child_other) = promote_checklist_entry(
        f.pool(),
        &owner,
        parent_other_id,
        Uuid::parse_str(&entry_other.id).unwrap(),
        None,
        PromoteChecklistRequest {
            expected_version: None,
        },
    )
    .await
    .unwrap();

    // 2. Assigned to the actor -> no notification.
    let parent_self = f
        .new_item(&owner, "Parent self", Some(company), Some(owner.user_id))
        .await;
    let parent_self_id = Uuid::parse_str(&parent_self.id).unwrap();
    let entry_self = add_checklist_entry(
        f.pool(),
        &owner,
        parent_self_id,
        None,
        NewChecklistEntry {
            text: "Self child".to_owned(),
            expected_version: parent_self.version,
        },
    )
    .await
    .unwrap();
    promote_checklist_entry(
        f.pool(),
        &owner,
        parent_self_id,
        Uuid::parse_str(&entry_self.id).unwrap(),
        None,
        PromoteChecklistRequest {
            expected_version: None,
        },
    )
    .await
    .unwrap();

    // 3. Parent's assignee lost access to the private project -> no notification, still succeeds.
    let parent_lost = f
        .new_item(&owner, "Parent lost", Some(private), Some(removed.user_id))
        .await;
    let parent_lost_id = Uuid::parse_str(&parent_lost.id).unwrap();
    let entry_lost = add_checklist_entry(
        f.pool(),
        &owner,
        parent_lost_id,
        None,
        NewChecklistEntry {
            text: "Lost child".to_owned(),
            expected_version: parent_lost.version,
        },
    )
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM task_project_members WHERE org_id = $1 AND project_id = $2 AND user_id = $3",
    )
    .bind(f.org_id)
    .bind(private)
    .bind(removed.user_id)
    .execute(f.pool())
    .await
    .unwrap();
    let (_, child_lost) = promote_checklist_entry(
        f.pool(),
        &owner,
        parent_lost_id,
        Uuid::parse_str(&entry_lost.id).unwrap(),
        None,
        PromoteChecklistRequest {
            expected_version: None,
        },
    )
    .await
    .unwrap();

    // Clear the parent-creation notifications, check only the promoted child events!
    f.drain().await;
    let child_lost_id = Uuid::parse_str(&child_lost.id).unwrap();

    let member_rows = f.inbox(&member).await;
    assert!(
        member_rows
            .iter()
            .any(|n| n.kind == "work_assigned"
                && n.target
                    .as_ref()
                    .is_some_and(|t| t.id == child_other.id)),
        "expected work_assigned notification for promoted child {}, got: {member_rows:?}",
        child_other.id
    );
    assert!(
        !f.inbox(&owner)
            .await
            .iter()
            .any(|n| n.kind == "work_assigned"),
        "actor must never receive self-assignment notification"
    );
    let lost_events: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM outbox_events
         WHERE org_id = $1 AND event_type = 'work_item.assigned' AND aggregate_id = $2",
    )
    .bind(f.org_id)
    .bind(child_lost_id)
    .fetch_one(f.pool())
    .await
    .unwrap();
    assert_eq!(
        lost_events, 0,
        "must not emit work_item.assigned for an assignee who cannot open the item"
    );

    f.finish().await;
}

#[tokio::test]
async fn request_fulfillment_notifies_other_assignee_only() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Member", OrgRole::Member).await;
    let proj = f.create_project(&owner, "FUL", "company").await;

    let req_other = create_work_request(
        f.pool(),
        &member,
        &Uuid::now_v7().to_string(),
        NewWorkRequest {
            title: "Need access".to_owned(),
            description: "Please grant".to_owned(),
            project_id: Some(proj.to_string()),
            destination_team_id: None,
            priority: Some("medium".to_owned()),
            source_kind: None,
            source_id: None,
        },
    )
    .await
    .unwrap();
    let accepted_other = decide_work_request(
        f.pool(),
        &owner,
        Uuid::parse_str(&req_other.id).unwrap(),
        &Uuid::now_v7().to_string(),
        DecideWorkRequest {
            expected_version: req_other.version,
            decision: "accept".to_owned(),
            assignee_id: Some(member.user_id.to_string()),
            project_id: Some(proj.to_string()),
            destination_team_id: None,
            priority: None,
            reason: None,
            duplicate_of_id: None,
        },
    )
    .await
    .unwrap();
    let task_other_id = accepted_other.result_item_id.as_deref().unwrap();

    let req_self = create_work_request(
        f.pool(),
        &member,
        &Uuid::now_v7().to_string(),
        NewWorkRequest {
            title: "Self task".to_owned(),
            description: "Owner takes it".to_owned(),
            project_id: Some(proj.to_string()),
            destination_team_id: None,
            priority: Some("medium".to_owned()),
            source_kind: None,
            source_id: None,
        },
    )
    .await
    .unwrap();
    decide_work_request(
        f.pool(),
        &owner,
        Uuid::parse_str(&req_self.id).unwrap(),
        &Uuid::now_v7().to_string(),
        DecideWorkRequest {
            expected_version: req_self.version,
            decision: "accept".to_owned(),
            assignee_id: Some(owner.user_id.to_string()),
            project_id: Some(proj.to_string()),
            destination_team_id: None,
            priority: None,
            reason: None,
            duplicate_of_id: None,
        },
    )
    .await
    .unwrap();

    f.drain().await;
    let member_rows = f.inbox(&member).await;
    assert!(
        member_rows
            .iter()
            .any(|n| n.kind == "work_assigned"
                && n.target.as_ref().is_some_and(|t| t.id == task_other_id)),
        "expected work_assigned for fulfillment task {task_other_id}, got: {member_rows:?}"
    );
    assert!(
        !f.inbox(&owner)
            .await
            .iter()
            .any(|n| n.kind == "work_assigned"),
        "actor must never receive self-assignment notification on fulfillment"
    );

    f.finish().await;
}

#[tokio::test]
async fn observation_followup_notifies_other_assignee_only() {
    let f = Fixture::new().await;
    let owner = f.add_user("Owner", OrgRole::Owner).await;
    let member = f.add_user("Member", OrgRole::Member).await;
    let proj = f.create_project(&owner, "MET", "company").await;

    let metric = create_metric(
        f.pool(),
        &owner,
        &Uuid::now_v7().to_string(),
        NewMetric {
            name: "Latency".to_owned(),
            unit: "number".to_owned(),
            direction: "lower_is_better".to_owned(),
            baseline: 100.0,
            target: 50.0,
            owner_id: None,
            window_label: "weekly".to_owned(),
            review_on: None,
            source_kind: "manual".to_owned(),
            source_ref: None,
            feature_id: None,
            project_id: Some(proj.to_string()),
            key_result_id: None,
            release_id: None,
        },
    )
    .await
    .unwrap();
    let obs = record_observation(
        f.pool(),
        &owner,
        Uuid::parse_str(&metric.id).unwrap(),
        &Uuid::now_v7().to_string(),
        NewObservation {
            value: 120.0,
            observed_on: "2026-12-01".to_owned(),
            source_kind: "manual".to_owned(),
            source_ref: None,
            learning: "Spiked under load".to_owned(),
            supersedes_id: None,
        },
    )
    .await
    .unwrap();
    let obs_id = Uuid::parse_str(&obs.id).unwrap();

    let fu_other = create_followup(
        f.pool(),
        &owner,
        obs_id,
        &Uuid::now_v7().to_string(),
        NewObservationFollowup {
            product_id: None,
            title: "Investigate spike".to_owned(),
            owner_id: Some(member.user_id.to_string()),
        },
    )
    .await
    .unwrap();
    let fu_other_item_id = fu_other.work_item_id.as_deref().unwrap();

    let obs2 = record_observation(
        f.pool(),
        &owner,
        Uuid::parse_str(&metric.id).unwrap(),
        &Uuid::now_v7().to_string(),
        NewObservation {
            value: 110.0,
            observed_on: "2026-12-02".to_owned(),
            source_kind: "manual".to_owned(),
            source_ref: None,
            learning: "Still high".to_owned(),
            supersedes_id: None,
        },
    )
    .await
    .unwrap();
    create_followup(
        f.pool(),
        &owner,
        Uuid::parse_str(&obs2.id).unwrap(),
        &Uuid::now_v7().to_string(),
        NewObservationFollowup {
            product_id: None,
            title: "Self follow-up".to_owned(),
            owner_id: None,
        },
    )
    .await
    .unwrap();

    f.drain().await;
    let member_rows = f.inbox(&member).await;
    assert!(
        member_rows
            .iter()
            .any(|n| n.kind == "work_assigned"
                && n.target
                    .as_ref()
                    .is_some_and(|t| t.id == fu_other_item_id)),
        "expected work_assigned for follow-up {fu_other_item_id}, got: {member_rows:?}"
    );
    assert!(
        !f.inbox(&owner)
            .await
            .iter()
            .any(|n| n.kind == "work_assigned"),
        "actor must never receive self-assignment notification on follow-up"
    );

    f.finish().await;
}
