//! PostgreSQL tests for what a `following` split does to the meeting of the rows it moves, and
//! for the isolation of a second series of the same organizer: a cancelled tail occurrence ends
//! up with the new series' own meeting when the split keeps the old link, and no add, remove or
//! split on one series changes another series' stored conference.

use std::sync::Arc;

use achilles_calendar::{EditTarget, EventService, ListEventsQuery, UpdateEvent};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use super::occurrence_conference::{
    FakeProvisioner, OCC, ProvisionCall, conf_of, linked_series, meeting_id_of, member,
    row_conference, this_patch,
};
use super::pg::TestDb;
use super::setup_org_and_users;

/// `(id, conference)` for the master and every exception row of the series, ordered by id.
async fn series_conferences(
    pool: &PgPool,
    org_id: Uuid,
    master_id: Uuid,
) -> Vec<(Uuid, Option<Value>)> {
    sqlx::query_as(
        "SELECT id, conference FROM calendar_events \
         WHERE org_id = $1 AND (id = $2 OR series_id = $2) ORDER BY id",
    )
    .bind(org_id)
    .bind(master_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn tombstone_id_of(pool: &PgPool, org_id: Uuid, master_id: Uuid) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn series_id_of(pool: &PgPool, org_id: Uuid, event_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT series_id FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(event_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn keep_link_split(at: usize) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("following".to_owned()),
        instance_start: Some(OCC[at].to_owned()),
        title: Some(Some("Part two".to_owned())),
        ..Default::default()
    }
}

#[tokio::test]
async fn split_keeping_the_link_gives_a_moved_tombstone_the_new_series_meeting() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(OCC[4].to_owned()),
        },
    )
    .await
    .unwrap();
    let tombstone = tombstone_id_of(&db.pool, org_id, master.id).await;
    assert_eq!(
        row_conference(&db.pool, org_id, tombstone).await,
        Some(master_conf.clone()),
        "the tombstone copies the series link when it is created"
    );

    fake.clear_calls();
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    assert_ne!(new_master.id, master.id);
    let new_conf = new_master
        .conference
        .clone()
        .expect("a split that keeps the link provisions a meeting of its own");
    assert_ne!(meeting_id_of(&Some(new_conf.clone())), meeting);
    assert_eq!(
        row_conference(&db.pool, org_id, tombstone).await,
        Some(new_conf),
        "the moved tombstone carries the new series' meeting"
    );
    assert_eq!(
        series_id_of(&db.pool, org_id, tombstone).await,
        new_master.id
    );
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
    assert!(
        fake.calls()
            .iter()
            .all(|c| matches!(c, ProvisionCall::Provision(_))),
        "the split must cancel nothing, got {:?}",
        fake.calls()
    );

    db.finish().await;
}

#[tokio::test]
async fn split_keeping_the_link_gives_a_dropped_and_cancelled_occurrence_the_new_meeting() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let dropped = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(3)
            },
        )
        .await
        .unwrap();
    assert_eq!(dropped.conference, None);
    svc.cancel(&owner, dropped.id).await.unwrap();
    assert_eq!(row_conference(&db.pool, org_id, dropped.id).await, None);

    fake.clear_calls();
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    assert_ne!(new_master.id, master.id);
    let new_conf = new_master
        .conference
        .clone()
        .expect("a split that keeps the link provisions a meeting of its own");
    assert_ne!(meeting_id_of(&Some(new_conf.clone())), meeting);
    assert_eq!(
        row_conference(&db.pool, org_id, dropped.id).await,
        Some(new_conf),
        "the dropped and cancelled occurrence follows the new series' meeting"
    );
    assert_eq!(
        series_id_of(&db.pool, org_id, dropped.id).await,
        new_master.id
    );
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
    assert!(
        fake.calls()
            .iter()
            .all(|c| matches!(c, ProvisionCall::Provision(_))),
        "the split must cancel nothing, got {:?}",
        fake.calls()
    );

    db.finish().await;
}

#[tokio::test]
async fn split_keeping_the_link_gives_a_dropped_live_occurrence_the_new_meeting() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let dropped = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(3)
            },
        )
        .await
        .unwrap();
    assert_eq!(dropped.conference, None);

    fake.clear_calls();
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    assert_ne!(new_master.id, master.id);
    let new_conf = new_master
        .conference
        .clone()
        .expect("a split that keeps the link provisions a meeting of its own");
    assert_ne!(meeting_id_of(&Some(new_conf.clone())), meeting);

    // The split deletes the live exception row, so the occurrence falls back to the new series'
    // view and shows its meeting.
    let live_left: i64 = sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE id = $1")
        .bind(dropped.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        live_left, 0,
        "the live exception row is deleted by the split"
    );
    let window = svc
        .list(
            &owner,
            ListEventsQuery::parse(
                Some("2027-01-27T00:00:00.000Z"),
                Some("2027-01-28T00:00:00.000Z"),
                None,
                None,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(window.data.len(), 1, "one occurrence in the window");
    let occurrence = &window.data[0];
    assert_eq!(occurrence.start_at, OCC[3]);
    assert_eq!(occurrence.series_id, Some(new_master.id));
    assert_eq!(
        occurrence.conference,
        Some(new_conf),
        "the occurrence that had dropped the meeting shows the new series' meeting"
    );
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
    assert!(
        fake.calls()
            .iter()
            .all(|c| matches!(c, ProvisionCall::Provision(_))),
        "the split must cancel nothing, got {:?}",
        fake.calls()
    );

    db.finish().await;
}

#[tokio::test]
async fn operations_on_one_series_leave_another_series_conferences_byte_for_byte_unchanged() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (touched, _touched_conf, touched_meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;
    let (other, _other_conf, _other_meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    // The other series holds its own dropped and cancelled occurrences.
    let other_dropped = svc
        .update(
            &owner,
            other.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    svc.cancel_scoped(
        &owner,
        other.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(OCC[2].to_owned()),
        },
    )
    .await
    .unwrap();
    let before = series_conferences(&db.pool, org_id, other.id).await;
    assert_eq!(before.len(), 3, "master, dropped exception and tombstone");
    assert!(
        before
            .iter()
            .any(|(id, conf)| *id == other.id && conf.is_some())
    );
    assert!(
        before
            .iter()
            .any(|(id, conf)| *id == other_dropped.id && conf.is_none())
    );

    fake.clear_calls();
    svc.add_conference(&owner, touched.id).await.unwrap();
    let new_touched = svc
        .update(&owner, touched.id, keep_link_split(2))
        .await
        .unwrap();
    let new_meeting = meeting_id_of(&new_touched.conference);
    svc.remove_conference(&owner, touched.id).await.unwrap();

    let after = series_conferences(&db.pool, org_id, other.id).await;
    assert_eq!(
        after, before,
        "the other series' conference column must not move"
    );

    // Every provisioner call belongs to the touched series.
    for call in fake.calls() {
        match call {
            ProvisionCall::Provision(req) => assert!(
                req.calendar_event_id == touched.id || req.calendar_event_id == new_touched.id,
                "provision outside the touched series: {req:?}"
            ),
            ProvisionCall::Cancel { meeting_id, .. } => assert!(
                meeting_id == touched_meeting || meeting_id == new_meeting,
                "cancel outside the touched series: {call:?}"
            ),
            ProvisionCall::EventCancelled { .. } => panic!("no event was cancelled: {call:?}"),
        }
    }

    db.finish().await;
}
