//! W2-14 acceptance tests (docs/notifications.md): visibility-aware counts, restricted recounts,
//! thread-reply closes, `once`, paging across a bump, dead-failure pruning, and count failures.

use super::*;
use achilles_core::error::ApiError;
use base64ct::{Base64UrlUnpadded, Encoding};

/// Source `ctrl`. Its targets are steered by `target_type`: `hidden` is never visible, `locked`
/// makes `visible` fail, anything else is visible.
struct ControlledSource;

impl NotificationSource for ControlledSource {
    fn key(&self) -> &'static str {
        "ctrl"
    }

    fn event_types(&self) -> &'static [&'static str] {
        &["ctrl.notify", "ctrl.recount", "ctrl.mark_parent"]
    }

    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            let recipient = event.target.expect("target");
            let payload = event.payload;
            let kind = || static_kind(payload["kind"].as_str().expect("kind"));
            let actions = match event.event_type {
                "ctrl.recount" => vec![SourceAction::Recount { recipient }],
                "ctrl.mark_parent" => vec![SourceAction::MarkReadByParent {
                    recipient,
                    kind: kind(),
                    parent_id: uuid_field(payload, "parentId"),
                    up_to_seq: payload["upToSeq"].as_i64().expect("upToSeq"),
                }],
                _ => vec![SourceAction::Notify(Draft {
                    recipient,
                    kind: kind(),
                    actor_id: None,
                    target: TargetRef {
                        target_type: payload["targetType"]
                            .as_str()
                            .expect("targetType")
                            .to_owned(),
                        id: uuid_field(payload, "targetId"),
                        parent_id: payload
                            .get("parentId")
                            .and_then(Value::as_str)
                            .map(|raw| Uuid::parse_str(raw).expect("parentId")),
                    },
                    preview: payload["preview"].as_str().map(str::to_owned),
                    group_key: payload["groupKey"].as_str().map(str::to_owned),
                    group_seq: payload["groupSeq"].as_i64(),
                    once: payload["once"].as_bool().unwrap_or(false),
                })],
            };
            Ok(actions)
        })
    }

    fn visible<'a>(
        &'a self,
        _viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move {
            if targets.iter().any(|t| t.target_type == "locked") {
                return Err(SourceError::Other("injected visibility failure".to_owned()));
            }
            Ok(targets.iter().map(|t| t.target_type != "hidden").collect())
        })
    }
}

fn static_kind(raw: &str) -> &'static str {
    match raw {
        "ctrl_a" => "ctrl_a",
        "ctrl_b" => "ctrl_b",
        other => panic!("unknown test kind {other}"),
    }
}

fn uuid_field(payload: &Value, name: &str) -> Uuid {
    Uuid::parse_str(payload[name].as_str().expect(name)).expect(name)
}

async fn ctrl_fixture() -> Fixture {
    let mut f = Fixture::new().await;
    f.registry = Arc::new(
        NotificationRegistry::new()
            .register(Arc::new(FakeSource::new(Arc::clone(&f.fail_flag))))
            .unwrap()
            .register(Arc::new(ControlledSource))
            .unwrap(),
    );
    f
}

fn caller_of(f: &Fixture, user_id: Uuid) -> Caller {
    Caller {
        org_id: f.org_id,
        user_id,
        is_guest: false,
    }
}

fn limit(n: u32) -> ListParams {
    ListParams {
        limit: Some(n.to_string()),
        ..Default::default()
    }
}

/// Writes one outbox event for `recipient` in its own transaction.
async fn emit(f: &Fixture, recipient: Uuid, event_type: &str, payload: Value) {
    let mut tx = f.db.pool.begin().await.unwrap();
    insert_outbox_for(&mut tx, f.org_id, recipient, event_type, payload).await;
    tx.commit().await.unwrap();
}

async fn insert_outbox_for(
    conn: &mut PgConnection,
    org_id: Uuid,
    recipient: Uuid,
    event_type: &str,
    payload: Value,
) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) \
         VALUES ($1, $2, $3, 'item', $4, $2, $5, $6)",
    )
    .bind(id)
    .bind(org_id)
    .bind(event_type)
    .bind(Uuid::now_v7())
    .bind(recipient)
    .bind(payload)
    .execute(conn)
    .await
    .unwrap();
    id
}

/// Inserts a stored notification directly. `minutes_ago` sets `occurred_at`.
#[allow(
    clippy::too_many_arguments,
    reason = "a test helper that mirrors the row"
)]
async fn insert_row(
    pool: &PgPool,
    org_id: Uuid,
    recipient: Uuid,
    source: &str,
    kind: &str,
    target_type: &str,
    parent: Option<Uuid>,
    minutes_ago: i32,
    read: bool,
) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO notifications ( \
             id, org_id, recipient_id, source, kind, target_type, target_id, target_parent_id, \
             event_count, source_event_id, is_silent, occurred_at, read_at \
         ) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, false, \
                 now() - ($10::int * interval '1 minute'), \
                 CASE WHEN $11 THEN now() ELSE NULL END)",
    )
    .bind(id)
    .bind(org_id)
    .bind(recipient)
    .bind(source)
    .bind(kind)
    .bind(target_type)
    .bind(Uuid::now_v7())
    .bind(parent)
    .bind(Uuid::now_v7())
    .bind(minutes_ago)
    .bind(read)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Inserts a failure the consumer gave up on (or still retries), `age_days` since its update.
async fn insert_failure(f: &Fixture, age_days: i32, attempts: i32) -> Uuid {
    let mut tx = f.db.pool.begin().await.unwrap();
    let event_id = insert_outbox_for(
        &mut tx,
        f.org_id,
        f.recipient_id,
        "unregistered.event",
        json!({}),
    )
    .await;
    tx.commit().await.unwrap();
    sqlx::query(
        "INSERT INTO notification_ingest_failures (id, event_id, attempts, next_attempt_at, updated_at) \
         VALUES ($1, $2, $3, now() + interval '1 day', now() - ($4::int * interval '1 day'))",
    )
    .bind(Uuid::now_v7())
    .bind(event_id)
    .bind(attempts)
    .bind(age_days)
    .execute(&f.db.pool)
    .await
    .unwrap();
    event_id
}

/// The same cursor as a version 1 one: no snapshot, the old keyset behaviour.
fn as_version_one(cursor: &str) -> String {
    let bytes = Base64UrlUnpadded::decode_vec(cursor).unwrap();
    let mut value: Value = serde_json::from_slice(&bytes).unwrap();
    value["v"] = json!(1);
    value.as_object_mut().unwrap().remove("sx");
    Base64UrlUnpadded::encode_string(value.to_string().as_bytes())
}

#[tokio::test]
async fn hidden_and_unregistered_rows_are_not_counted() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    insert_row(
        &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "hidden", None, 0, false,
    )
    .await;
    insert_row(
        &f.db.pool, f.org_id, me, "ghost", "ctrl_a", "item", None, 0, false,
    )
    .await;
    let visible = insert_row(
        &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "item", None, 0, false,
    )
    .await;

    assert_eq!(
        f.service().unread_count(&caller_of(&f, me)).await.unwrap(),
        1
    );

    // The consumer's frame counts the same way: the new row plus the visible one.
    emit(
        &f,
        me,
        "ctrl.notify",
        json!({"kind": "ctrl_a", "targetType": "item", "targetId": Uuid::now_v7()}),
    )
    .await;
    assert_eq!(f.poll_until(1).await, 1);
    let created = f.publisher.take();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].2.event_type, "notification.created");
    assert_eq!(created[0].2.data["unreadCount"], 2);

    // Mark-read's count leaves them out as well.
    f.service()
        .mark_read(&caller_of(&f, me), visible)
        .await
        .unwrap();
    let read = f.publisher.take();
    assert_eq!(read.len(), 1);
    assert_eq!(read[0].2.event_type, "notification.read");
    assert_eq!(read[0].2.data["unreadCount"], 1);

    f.finish().await;
}

#[tokio::test]
async fn a_failing_source_makes_the_unread_count_an_internal_error() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    insert_row(
        &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "locked", None, 0, false,
    )
    .await;

    let err = f
        .service()
        .unread_count(&caller_of(&f, me))
        .await
        .unwrap_err();
    assert_eq!(ApiError::from(err).status(), 500);

    f.finish().await;
}

#[tokio::test]
async fn recount_publishes_restricted_frame_with_only_the_unread_count() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    insert_row(
        &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "hidden", None, 0, false,
    )
    .await;
    insert_row(
        &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "item", None, 0, false,
    )
    .await;

    // The second recount sends a frame too, although the count did not change.
    emit(&f, me, "ctrl.recount", json!({})).await;
    emit(&f, me, "ctrl.recount", json!({})).await;
    assert_eq!(f.poll_until(2).await, 2);

    let frames = f.publisher.take();
    assert_eq!(frames.len(), 2);
    for (_, user_id, event) in &frames {
        assert_eq!(*user_id, me);
        assert_eq!(event.event_type, "notification.restricted");
        assert_eq!(event.data, json!({"unreadCount": 1}));
    }

    f.finish().await;
}

#[tokio::test]
async fn mark_read_by_parent_closes_only_matching_thread_replies() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    let parent = Uuid::now_v7();
    let other_parent = Uuid::now_v7();

    // Rows in emission order: g1 is the only one that matches the close below.
    let rows = [
        ("ctrl_a", parent, "g1", Some(2)),
        ("ctrl_a", parent, "g2", Some(9)),
        ("ctrl_b", parent, "g3", Some(2)),
        ("ctrl_a", other_parent, "g4", Some(2)),
        ("ctrl_a", parent, "g5", None),
    ];
    for (kind, parent_id, group, seq) in rows {
        let mut payload = json!({
            "kind": kind,
            "targetType": "item",
            "targetId": Uuid::now_v7(),
            "parentId": parent_id,
            "groupKey": group,
        });
        if let Some(seq) = seq {
            payload["groupSeq"] = json!(seq);
        }
        emit(&f, me, "ctrl.notify", payload).await;
    }
    assert_eq!(f.poll_until(rows.len()).await, rows.len());
    let created = f.publisher.take();
    assert_eq!(created.len(), 5);
    let g1_id = created[0].2.data["notification"]["id"].clone();

    emit(
        &f,
        me,
        "ctrl.mark_parent",
        json!({"kind": "ctrl_a", "parentId": parent, "upToSeq": 5}),
    )
    .await;
    assert_eq!(f.poll_until(1).await, 1);

    let read = f.publisher.take();
    assert_eq!(read.len(), 1);
    assert_eq!(read[0].2.event_type, "notification.read");
    assert_eq!(read[0].2.data["ids"], json!([g1_id]));
    assert_eq!(read[0].2.data["unreadCount"], 4);
    assert!(read[0].2.data["upToOccurredAt"].is_null());

    f.finish().await;
}

#[tokio::test]
async fn once_stores_nothing_while_the_group_has_a_row() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    let payload = json!({
        "kind": "ctrl_a",
        "targetType": "item",
        "targetId": Uuid::now_v7(),
        "groupKey": "reaction:m1:r1",
        "groupSeq": 1,
        "once": true,
    });

    emit(&f, me, "ctrl.notify", payload.clone()).await;
    assert_eq!(f.poll_until(1).await, 1);
    let created = f.publisher.take();
    assert_eq!(created.len(), 1);
    let row_id: Uuid = created[0].2.data["notification"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // Still unread: the second draft of the group is dropped.
    emit(&f, me, "ctrl.notify", payload.clone()).await;
    assert_eq!(f.poll_until(1).await, 1);
    assert!(f.publisher.take().is_empty());

    f.service()
        .mark_read(&caller_of(&f, me), row_id)
        .await
        .unwrap();
    f.publisher.take();

    // Read: the group still has its row, so nothing is stored.
    emit(&f, me, "ctrl.notify", payload).await;
    assert_eq!(f.poll_until(1).await, 1);
    assert!(f.publisher.take().is_empty());

    let stored: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM notifications WHERE recipient_id = $1 AND group_key = 'reaction:m1:r1'",
    )
    .bind(me)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(stored, 1);

    f.finish().await;
}

#[tokio::test]
async fn a_bumped_row_comes_back_first_on_the_next_page() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    let svc = f.service();
    let caller = caller_of(&f, me);

    // Four grouped rows; ids[0] is the oldest.
    for i in 0..4 {
        emit(
            &f,
            me,
            "ctrl.notify",
            json!({"kind": "ctrl_a", "targetType": "item", "targetId": Uuid::now_v7(), "groupKey": format!("g{i}"), "groupSeq": 1}),
        )
        .await;
    }
    assert_eq!(f.poll_until(4).await, 4);
    let ids: Vec<String> = f
        .publisher
        .take()
        .iter()
        .map(|c| c.2.data["notification"]["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(ids.len(), 4);

    let page1 = svc.list(&caller, &limit(2)).await.unwrap();
    let page1_ids: Vec<String> = page1.data.iter().map(|n| n.id.clone()).collect();
    assert_eq!(page1_ids, vec![ids[3].clone(), ids[2].clone()]);
    let cursor = page1.next_cursor.clone().expect("next cursor");

    // Bump the oldest row: a new event in its group with a higher seq moves it to the top.
    emit(
        &f,
        me,
        "ctrl.notify",
        json!({"kind": "ctrl_a", "targetType": "item", "targetId": Uuid::now_v7(), "groupKey": "g0", "groupSeq": 2}),
    )
    .await;
    assert_eq!(f.poll_until(1).await, 1);
    f.publisher.take();

    let page2 = svc
        .list(
            &caller,
            &ListParams {
                cursor: Some(cursor),
                ..limit(2)
            },
        )
        .await
        .unwrap();
    let page2_ids: Vec<String> = page2.data.iter().map(|n| n.id.clone()).collect();
    assert_eq!(page2_ids, vec![ids[0].clone(), ids[1].clone()]);
    assert!(page2.next_cursor.is_none());

    let mut seen: Vec<String> = page1_ids.into_iter().chain(page2_ids).collect();
    seen.sort();
    seen.dedup();
    let mut all = ids.clone();
    all.sort();
    assert_eq!(seen, all);

    f.finish().await;
}

#[tokio::test]
async fn a_version_one_cursor_still_pages() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    let svc = f.service();
    let caller = caller_of(&f, me);

    for i in 0..4 {
        insert_row(
            &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "item", None, i, false,
        )
        .await;
    }

    let page1 = svc.list(&caller, &limit(2)).await.unwrap();
    assert_eq!(page1.data.len(), 2);
    let v1 = as_version_one(&page1.next_cursor.expect("next cursor"));

    let page2 = svc
        .list(
            &caller,
            &ListParams {
                cursor: Some(v1),
                ..limit(2)
            },
        )
        .await
        .unwrap();
    let page1_ids: Vec<&str> = page1.data.iter().map(|n| n.id.as_str()).collect();
    let page2_ids: Vec<&str> = page2.data.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(page2.data.len(), 2);
    assert!(page2_ids.iter().all(|id| !page1_ids.contains(id)));
    assert!(page2.next_cursor.is_none());

    f.finish().await;
}

#[tokio::test]
async fn more_than_one_hundred_moved_rows_is_an_invalid_cursor() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    let svc = f.service();
    let caller = caller_of(&f, me);

    for minutes_ago in 0..102 {
        insert_row(
            &f.db.pool,
            f.org_id,
            me,
            "ctrl",
            "ctrl_a",
            "item",
            None,
            minutes_ago,
            false,
        )
        .await;
    }
    let page1 = svc.list(&caller, &limit(1)).await.unwrap();
    let cursor = page1.next_cursor.clone().expect("next cursor");
    let top = Uuid::parse_str(&page1.data[0].id).unwrap();

    // Bump 101 rows above the cursor, after its snapshot.
    sqlx::query(
        "UPDATE notifications \
         SET occurred_at = now(), bump_xid = pg_current_xact_id() \
         WHERE recipient_id = $1 AND id <> $2",
    )
    .bind(me)
    .bind(top)
    .execute(&f.db.pool)
    .await
    .unwrap();

    let err = svc
        .list(
            &caller,
            &ListParams {
                cursor: Some(cursor),
                ..limit(1)
            },
        )
        .await
        .unwrap_err();
    let api = ApiError::from(err);
    assert_eq!(api.status(), 400);
    assert_eq!(api.field_errors()[0].field, "cursor");

    f.finish().await;
}

#[tokio::test]
async fn prune_deletes_only_dead_failures_older_than_seven_days() {
    let f = Fixture::new().await;
    let old_dead = insert_failure(&f, 8, 10).await;
    let fresh_dead = insert_failure(&f, 1, 10).await;
    let old_retrying = insert_failure(&f, 8, 3).await;

    f.poll().await;

    let remaining: Vec<Uuid> =
        sqlx::query_scalar("SELECT event_id FROM notification_ingest_failures")
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    assert!(!remaining.contains(&old_dead));
    assert!(remaining.contains(&fresh_dead));
    assert!(remaining.contains(&old_retrying));

    f.finish().await;
}

#[tokio::test]
async fn prune_removes_at_most_one_hundred_rows_per_poll() {
    let f = Fixture::new().await;
    for _ in 0..150 {
        insert_failure(&f, 8, 10).await;
    }

    f.poll().await;

    let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM notification_ingest_failures")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(remaining, 50);

    f.finish().await;
}

#[tokio::test]
async fn a_count_failure_drops_only_that_recipients_frames_and_commits_the_batch() {
    let f = ctrl_fixture().await;
    let me = f.recipient_id;
    let other = create_member(&f.db.pool, f.org_id, "member", "Other").await;
    // `me` has a row whose visibility check fails, so the count for `me` fails. `other` has none.
    insert_row(
        &f.db.pool, f.org_id, me, "ctrl", "ctrl_a", "locked", None, 0, false,
    )
    .await;

    let mut tx = f.db.pool.begin().await.unwrap();
    for recipient in [me, other] {
        insert_outbox_for(
            &mut tx,
            f.org_id,
            recipient,
            "ctrl.notify",
            json!({"kind": "ctrl_a", "targetType": "item", "targetId": Uuid::now_v7()}),
        )
        .await;
    }
    tx.commit().await.unwrap();

    assert_eq!(f.poll_until(2).await, 2);

    let frames = f.publisher.take();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].1, other);
    assert_eq!(frames[0].2.event_type, "notification.created");
    assert_eq!(frames[0].2.data["unreadCount"], 1);

    // The batch committed: `me`'s row is stored even though its frame was dropped.
    let stored_for_me: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM notifications WHERE recipient_id = $1 AND target_type = 'item'",
    )
    .bind(me)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(stored_for_me, 1);

    f.finish().await;
}
