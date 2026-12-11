#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-notify` (`--features pg-tests`).

#[path = "postgres/consumer_scan.rs"]
mod consumer_scan;
#[path = "postgres/dnd.rs"]
mod dnd;
#[path = "postgres/held_rows.rs"]
mod held_rows;
#[path = "postgres/long_transactions.rs"]
mod long_transactions;
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "postgres/w2_14.rs"]
mod w2_14;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use achilles_notify::{
    BoxFuture, Caller, Draft, ListParams, NotificationEvent, NotificationPublisher,
    NotificationRegistry, NotificationService, NotificationSource, SourceAction, SourceError,
    SourceEvent, TargetRef, Viewer, poll_once,
};
use pg::TestDb;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[derive(Default, Clone)]
struct RecordingPublisher {
    events: Arc<Mutex<Vec<(Uuid, Uuid, NotificationEvent)>>>,
}

impl RecordingPublisher {
    fn take(&self) -> Vec<(Uuid, Uuid, NotificationEvent)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl NotificationPublisher for RecordingPublisher {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: NotificationEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

/// Test source that reads `test.notify`, `test.dm`, `test.read`, and `test.fail`.
struct FakeSource {
    fail_flag: Arc<AtomicBool>,
}

impl FakeSource {
    fn new(fail_flag: Arc<AtomicBool>) -> Self {
        Self { fail_flag }
    }
}

impl NotificationSource for FakeSource {
    fn key(&self) -> &'static str {
        "test_src"
    }

    fn event_types(&self) -> &'static [&'static str] {
        &["test.notify", "test.dm", "test.read", "test.fail"]
    }

    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            if event.event_type == "test.fail" && self.fail_flag.load(Ordering::SeqCst) {
                return Err(SourceError::Other("injected failure".to_owned()));
            }
            if event.event_type == "test.read" {
                let recipient = event.target.expect("target");
                let conv_id: Uuid = serde_json::from_value(event.payload["groupId"].clone())
                    .map_err(|e| SourceError::Payload {
                        event_type: event.event_type.to_owned(),
                        reason: e.to_string(),
                    })?;
                let up_to_seq = event.payload["upToSeq"].as_i64().unwrap();
                return Ok(vec![SourceAction::MarkRead {
                    recipient,
                    kind: "test_dm",
                    group_key: conv_id.to_string(),
                    up_to_seq,
                }]);
            }

            let recipient = event.target.expect("target");
            let actor_id: Uuid = serde_json::from_value(event.payload["actorId"].clone()).unwrap();
            let target_id: Uuid =
                serde_json::from_value(event.payload["targetId"].clone()).unwrap();
            let preview = event.payload["preview"].as_str().map(str::to_owned);

            if event.event_type == "test.dm" {
                let seq = event.payload["seq"].as_i64().unwrap();
                return Ok(vec![SourceAction::Notify(Draft {
                    recipient,
                    kind: "test_dm",
                    actor_id: Some(actor_id),
                    target: TargetRef {
                        target_type: "conversation".to_owned(),
                        id: target_id,
                        parent_id: None,
                    },
                    preview,
                    group_key: Some(target_id.to_string()),
                    group_seq: Some(seq),
                    once: false,
                })]);
            }

            Ok(vec![SourceAction::Notify(Draft {
                recipient,
                kind: "test_item",
                actor_id: Some(actor_id),
                target: TargetRef {
                    target_type: "item".to_owned(),
                    id: target_id,
                    parent_id: None,
                },
                preview,
                group_key: None,
                group_seq: None,
                once: false,
            })])
        })
    }

    fn visible<'a>(
        &'a self,
        _viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move { Ok(vec![true; targets.len()]) })
    }
}

struct Fixture {
    db: TestDb,
    org_id: Uuid,
    actor_id: Uuid,
    recipient_id: Uuid,
    fail_flag: Arc<AtomicBool>,
    registry: Arc<NotificationRegistry>,
    publisher: RecordingPublisher,
}

impl Fixture {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Notify Test Org')")
            .bind(org_id)
            .execute(&db.pool)
            .await
            .unwrap();

        let actor_id = create_member(&db.pool, org_id, "member", "Actor").await;
        let recipient_id = create_member(&db.pool, org_id, "member", "Recipient").await;

        let fail_flag = Arc::new(AtomicBool::new(false));
        let registry = Arc::new(
            NotificationRegistry::new()
                .register(Arc::new(FakeSource::new(Arc::clone(&fail_flag))))
                .unwrap(),
        );
        let publisher = RecordingPublisher::default();

        Self {
            db,
            org_id,
            actor_id,
            recipient_id,
            fail_flag,
            registry,
            publisher,
        }
    }

    fn service(&self) -> NotificationService {
        NotificationService::new(
            self.db.pool.clone(),
            Arc::clone(&self.registry),
            Arc::new(self.publisher.clone()),
        )
    }

    async fn poll(&self) -> usize {
        poll_once(&self.db.pool, &self.registry, &self.publisher)
            .await
            .unwrap()
    }

    // Polls until `expected` rows have been scanned or a deadline passes. An open outbox writer
    // with an older xid holds the scan back until it ends, and a passed transaction's rows are read
    // on the poll after it ends; the production loop re-polls every 500 ms, and the tests mirror
    // that instead of taking one instant snapshot.
    async fn poll_until(&self, expected: usize) -> usize {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let mut total = 0;
        while total < expected {
            total += self.poll().await;
            if total < expected {
                assert!(
                    std::time::Instant::now() < deadline,
                    "poll_until: waited for {expected} scanned rows, got {total}"
                );
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
        total
    }

    async fn insert_outbox(
        &self,
        conn: &mut PgConnection,
        id: Uuid,
        event_type: &str,
        payload: Value,
    ) {
        sqlx::query(
            "INSERT INTO outbox_events \
             (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) \
             VALUES ($1, $2, $3, 'item', $4, $2, $5, $6)",
        )
        .bind(id)
        .bind(self.org_id)
        .bind(event_type)
        .bind(Uuid::now_v7())
        .bind(self.recipient_id)
        .bind(payload)
        .execute(conn)
        .await
        .unwrap();
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

async fn create_member(pool: &PgPool, org_id: Uuid, role: &str, name: &str) -> Uuid {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();

    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();

    user_id
}

#[tokio::test]
async fn lower_xid_transaction_committing_later_is_still_ingested() {
    let f = Fixture::new().await;

    // Start tx_a first and insert an outbox row so PostgreSQL assigns it a lower xid.
    let mut tx_a = f.db.pool.begin().await.unwrap();
    let id_a = Uuid::now_v7();
    let target_a = Uuid::now_v7();
    f.insert_outbox(
        &mut tx_a,
        id_a,
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": target_a, "preview": "from tx A" }),
    )
    .await;

    // Start and commit tx_b while tx_a is still open, giving B a higher xid.
    let mut tx_b = f.db.pool.begin().await.unwrap();
    let id_b = Uuid::now_v7();
    let target_b = Uuid::now_v7();
    f.insert_outbox(
        &mut tx_b,
        id_b,
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": target_b, "preview": "from tx B" }),
    )
    .await;
    tx_b.commit().await.unwrap();

    // While tx_a is uncommitted, pg_snapshot_xmin holds the scan before tx_a's xid so tx_b is not
    // scanned ahead of tx_a.
    assert_eq!(f.poll().await, 0);
    assert!(f.publisher.take().is_empty());

    tx_a.commit().await.unwrap();

    // Once tx_a commits, both A and B are ingested in (tx_id, id) order.
    assert_eq!(f.poll_until(2).await, 2);
    let published = f.publisher.take();
    assert_eq!(published.len(), 2);

    let caller = Caller {
        org_id: f.org_id,
        user_id: f.recipient_id,
        is_guest: false,
    };
    let page = f
        .service()
        .list(&caller, &ListParams::default())
        .await
        .unwrap();
    let previews: Vec<Option<&str>> = page.data.iter().map(|n| n.preview.as_deref()).collect();
    assert!(previews.contains(&Some("from tx A")));
    assert!(previews.contains(&Some("from tx B")));

    f.finish().await;
}

#[tokio::test]
async fn row_below_cursor_is_never_ingested() {
    let f = Fixture::new().await;

    // Insert two rows in the same transaction with id_1 < id_2.
    let id_1 = Uuid::from_u128(0x0193_e7a0_0000_7000_8000_0000_0000_0001);
    let id_2 = Uuid::from_u128(0x0193_e7a0_0000_7000_8000_0000_0000_0002);
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        id_1,
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "below cursor" }),
    )
    .await;
    f.insert_outbox(
        &mut tx,
        id_2,
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "above cursor" }),
    )
    .await;
    tx.commit().await.unwrap();

    // Advance the cursor past (tx_id, id_1) directly.
    let tx_id: String = sqlx::query_scalar("SELECT tx_id::text FROM outbox_events WHERE id = $1")
        .bind(id_1)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE outbox_consumers SET last_tx_id = $1::text::xid8, last_id = $2 WHERE name = 'notify'",
    )
    .bind(&tx_id)
    .bind(id_1)
    .execute(&f.db.pool)
    .await
    .unwrap();

    assert_eq!(f.poll_until(1).await, 1);

    let caller = Caller {
        org_id: f.org_id,
        user_id: f.recipient_id,
        is_guest: false,
    };
    let page = f
        .service()
        .list(&caller, &ListParams::default())
        .await
        .unwrap();
    assert_eq!(page.data.len(), 1);
    assert_eq!(page.data[0].preview.as_deref(), Some("above cursor"));

    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn two_concurrent_consumers_ingest_each_event_once() {
    let f = Fixture::new().await;

    let mut tx = f.db.pool.begin().await.unwrap();
    for i in 0..20 {
        f.insert_outbox(
            &mut tx,
            Uuid::now_v7(),
            "test.notify",
            json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": format!("item {i}") }),
        )
        .await;
    }
    tx.commit().await.unwrap();

    let (r1, r2) = tokio::join!(
        poll_once(&f.db.pool, &f.registry, &f.publisher),
        poll_once(&f.db.pool, &f.registry, &f.publisher),
    );
    let mut total_scanned = r1.unwrap() + r2.unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while total_scanned < 20 {
        assert!(
            std::time::Instant::now() < deadline,
            "two_concurrent: waited for 20 scanned rows, got {total_scanned}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        total_scanned += poll_once(&f.db.pool, &f.registry, &f.publisher)
            .await
            .unwrap();
    }
    assert_eq!(total_scanned, 20);
    assert_eq!(f.publisher.take().len(), 20);

    let caller = Caller {
        org_id: f.org_id,
        user_id: f.recipient_id,
        is_guest: false,
    };
    assert_eq!(f.service().unread_count(&caller).await.unwrap(), 20);

    f.finish().await;
}

#[tokio::test]
async fn failing_source_records_failure_without_blocking_next_event_and_succeeds_on_retry() {
    let f = Fixture::new().await;
    f.fail_flag.store(true, Ordering::SeqCst);

    let fail_id = Uuid::from_u128(0x0193_e7a0_0000_7000_8000_0000_0000_0010);
    let good_id = Uuid::from_u128(0x0193_e7a0_0000_7000_8000_0000_0000_0020);
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        fail_id,
        "test.fail",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "recovered" }),
    )
    .await;
    f.insert_outbox(
        &mut tx,
        good_id,
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "unblocked" }),
    )
    .await;
    tx.commit().await.unwrap();

    assert_eq!(f.poll_until(2).await, 2);

    // Only `good_id` was stored and published.
    let published = f.publisher.take();
    assert_eq!(published.len(), 1);
    assert_eq!(published[0].2.data["notification"]["preview"], "unblocked");

    let (attempts, delayed): (i32, bool) = sqlx::query_as(
        "SELECT attempts, next_attempt_at > now() FROM notification_ingest_failures WHERE event_id = $1",
    )
    .bind(fail_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(attempts, 1);
    assert!(delayed);

    // Make the failure due while still failing -> attempts becomes 2.
    sqlx::query(
        "UPDATE notification_ingest_failures SET next_attempt_at = now() WHERE event_id = $1",
    )
    .bind(fail_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(f.poll().await, 0);
    let attempts_after: i32 =
        sqlx::query_scalar("SELECT attempts FROM notification_ingest_failures WHERE event_id = $1")
            .bind(fail_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(attempts_after, 2);
    assert!(f.publisher.take().is_empty());

    // Clear failure and make retry due -> succeeds, deletes failure row, stores and publishes.
    f.fail_flag.store(false, Ordering::SeqCst);
    sqlx::query(
        "UPDATE notification_ingest_failures SET next_attempt_at = now() WHERE event_id = $1",
    )
    .bind(fail_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(f.poll().await, 0);

    let remaining_failures: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM notification_ingest_failures WHERE event_id = $1")
            .bind(fail_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(remaining_failures, 0);

    let retry_published = f.publisher.take();
    assert_eq!(retry_published.len(), 1);
    assert_eq!(
        retry_published[0].2.data["notification"]["preview"],
        "recovered"
    );

    f.finish().await;
}

#[tokio::test]
async fn group_bump_with_lower_seq_preserves_preview_and_partial_mark_read_stays_unread() {
    let f = Fixture::new().await;
    let second_actor = create_member(&f.db.pool, f.org_id, "member", "Second Actor").await;
    let conv_id = Uuid::now_v7();

    // First insert seq 5.
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        Uuid::now_v7(),
        "test.dm",
        json!({ "actorId": f.actor_id, "targetId": conv_id, "seq": 5, "preview": "msg 5" }),
    )
    .await;
    tx.commit().await.unwrap();
    assert_eq!(f.poll_until(1).await, 1);
    let created = f.publisher.take();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].2.event_type, "notification.created");
    assert_eq!(created[0].2.data["notification"]["isSilent"], false);

    // Out-of-order bump with lower seq 3 does not replace preview, actorId, or stored group_seq,
    // and its frame is forced silent so the client cannot toast the stale preview again.
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        Uuid::now_v7(),
        "test.dm",
        json!({ "actorId": second_actor, "targetId": conv_id, "seq": 3, "preview": "msg 3" }),
    )
    .await;
    tx.commit().await.unwrap();
    assert_eq!(f.poll_until(1).await, 1);
    let bumped = f.publisher.take();
    assert_eq!(bumped.len(), 1);
    assert_eq!(bumped[0].2.event_type, "notification.updated");
    assert_eq!(bumped[0].2.data["notification"]["count"], 2);
    assert_eq!(bumped[0].2.data["notification"]["preview"], "msg 5");
    assert_eq!(bumped[0].2.data["notification"]["isSilent"], true);
    assert_eq!(
        bumped[0].2.data["notification"]["actorId"],
        f.actor_id.to_string()
    );

    // A higher seq 6 replaces the preview and frames normally (DND off, so not silent).
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        Uuid::now_v7(),
        "test.dm",
        json!({ "actorId": second_actor, "targetId": conv_id, "seq": 6, "preview": "msg 6" }),
    )
    .await;
    tx.commit().await.unwrap();
    assert_eq!(f.poll_until(1).await, 1);
    let replaced = f.publisher.take();
    assert_eq!(replaced.len(), 1);
    assert_eq!(replaced[0].2.event_type, "notification.updated");
    assert_eq!(replaced[0].2.data["notification"]["count"], 3);
    assert_eq!(replaced[0].2.data["notification"]["preview"], "msg 6");
    assert_eq!(replaced[0].2.data["notification"]["isSilent"], false);

    // MarkRead with up_to_seq = 4 (< stored group_seq 6) leaves the group unread.
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        Uuid::now_v7(),
        "test.read",
        json!({ "groupId": conv_id, "upToSeq": 4 }),
    )
    .await;
    tx.commit().await.unwrap();
    assert_eq!(f.poll_until(1).await, 1);
    assert!(f.publisher.take().is_empty());

    let caller = Caller {
        org_id: f.org_id,
        user_id: f.recipient_id,
        is_guest: false,
    };
    let page = f
        .service()
        .list(&caller, &ListParams::default())
        .await
        .unwrap();
    assert_eq!(page.data.len(), 1);
    assert!(!page.data[0].is_read);
    assert_eq!(page.data[0].preview.as_deref(), Some("msg 6"));
    assert_eq!(page.data[0].count, 3);
    // The forced silence applies to the frame only; the stored row keeps the DND answer.
    assert!(!page.data[0].is_silent);

    // MarkRead with up_to_seq = 6 closes the group and publishes notification.read.
    let mut tx = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut tx,
        Uuid::now_v7(),
        "test.read",
        json!({ "groupId": conv_id, "upToSeq": 6 }),
    )
    .await;
    tx.commit().await.unwrap();
    assert_eq!(f.poll_until(1).await, 1);
    let read_events = f.publisher.take();
    assert_eq!(read_events.len(), 1);
    assert_eq!(read_events[0].2.event_type, "notification.read");
    assert_eq!(read_events[0].2.data["unreadCount"], 0);
    assert_eq!(f.service().unread_count(&caller).await.unwrap(), 0);

    f.finish().await;
}
