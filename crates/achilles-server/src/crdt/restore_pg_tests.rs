//! PostgreSQL tests of what the restore route does with a live room: when its socket closes, and
//! when it must stay open. A real store on a fresh database, with the commit seam standing in for a
//! commit whose reply is late or lost. Included by `restore.rs`; needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

use std::io;

use achilles_collab::config::CollabConfig;
use achilles_collab::transport::{DocInbound, DocOutbound};
use achilles_crdt::{BoxFuture, CommitSeam, INITIAL_GENERATION, VersionChange, VersionDenied};
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use yrs::{ReadTxn, StateVector, Text, Transact};

use super::*;
use crate::crdt::socket_doubles::pg::TestDb;
use crate::crdt::socket_doubles::*;

struct Allow;

impl VersionGuard for Allow {
    fn check<'a>(&'a self, _: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async { Ok(()) })
    }

    fn record<'a>(
        &'a self,
        _: &'a mut PgConnection,
        _: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async { Ok(()) })
    }
}

fn store(pool: &PgPool) -> CrdtStore {
    CrdtStore::new(pool.clone()).with_extractor(Arc::new(BootHandler))
}

/// An update that adds `word` at the start of the text `body`.
fn word(word: &str) -> Vec<u8> {
    let doc = yrs::Doc::new();
    let body = doc.get_or_insert_text("body");
    body.insert(&mut doc.transact_mut(), 0, word);
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// An organization, a member and a `doc` asset of theirs.
async fn document(pool: &PgPool) -> VersionScope {
    let scope = VersionScope {
        org_id: Uuid::now_v7(),
        asset_id: Uuid::now_v7(),
        actor_id: Uuid::now_v7(),
    };
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Northwind')")
        .bind(scope.org_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO users (id, display_name, status) VALUES ($1, 'Ada', 'invited')")
        .bind(scope.actor_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(scope.org_id)
    .bind(scope.actor_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'doc', 'Launch plan', $3)",
    )
    .bind(scope.asset_id)
    .bind(scope.org_id)
    .bind(scope.actor_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    scope
}

/// A document with a kept version, one later edit and one member on its socket at generation 1.
struct Rig {
    db: TestDb,
    scope: VersionScope,
    version_id: Uuid,
    manager: Arc<RoomManager>,
    permits: Arc<Semaphore>,
    member: BootMember,
    _net: BootNet,
}

impl Rig {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let scope = document(&db.pool).await;
        let plain = store(&db.pool);
        let append = async |text: &str| {
            plain
                .append_updates(
                    scope.org_id,
                    scope.asset_id,
                    INITIAL_GENERATION,
                    &[&word(text)],
                )
                .await
                .unwrap();
        };
        append("Draft").await;
        let version = plain
            .name_live_state(&scope, "First draft", &Allow)
            .await
            .unwrap();
        append("Revised ").await;

        let access = Arc::new(BootAccess::new());
        let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
        let net = BootNet::new();
        let mut member = net
            .join(&manager, &access, scope.org_id, scope.asset_id)
            .await;
        boot_synced(&mut member).await;
        Self {
            db,
            scope,
            version_id: version.id,
            manager,
            permits: Arc::new(Semaphore::new(1)),
            member,
            _net: net,
        }
    }

    fn restore(&self, store: CrdtStore, expected_generation: i64) -> Restore {
        Restore {
            store: Arc::new(store),
            manager: Arc::clone(&self.manager),
            permits: Arc::clone(&self.permits),
            scope: self.scope.clone(),
            version_id: self.version_id,
            expected_generation,
        }
    }

    fn start(&self, store: CrdtStore) -> JoinHandle<Result<Restored, ApiError>> {
        tokio::spawn(self.restore(store, 1).run(Allow))
    }

    /// The generation of the head and the number of snapshots.
    async fn stored(&self) -> (i64, i64) {
        sqlx::query_as(
            "SELECT generation, (SELECT count(*) FROM crdt_snapshots WHERE asset_id = $1) \
             FROM crdt_heads WHERE asset_id = $1",
        )
        .bind(self.scope.asset_id)
        .fetch_one(&self.db.pool)
        .await
        .unwrap()
    }

    async fn expect_replaced_close(&mut self) {
        let (code, _) = boot_expect_close(&mut self.member, 15).await;
        assert_eq!(code, 4409);
    }

    async fn expect_open(&mut self, millis: u64) {
        let deadline = Instant::now() + Duration::from_millis(millis);
        while let Ok(frame) = tokio::time::timeout_at(deadline, self.member.out_rx.recv()).await {
            match frame {
                Some(DocOutbound::Ping) => {
                    let _ = self.member.in_tx.send(DocInbound::Pong);
                }
                Some(DocOutbound::Close { code, .. }) => panic!("the socket closed with {code}"),
                Some(_) => {}
                None => panic!("the socket ended"),
            }
        }
    }

    async fn finish(mut self) {
        self.member.abort();
        self.db.finish().await;
    }
}

async fn wait(notify: &Notify) {
    tokio::time::timeout(Duration::from_secs(10), notify.notified())
        .await
        .unwrap();
}

/// Keeps PostgreSQL from ending a transaction that a seam holds open for longer than a restore may.
async fn hold_open(tx: &mut Transaction<'static, Postgres>) {
    sqlx::query("SET LOCAL idle_in_transaction_session_timeout = 0")
        .execute(&mut **tx)
        .await
        .unwrap();
}

/// Commits normally, but only once the test says so.
fn slow_commit(started: Arc<Notify>, release: Arc<Notify>) -> CommitSeam {
    Arc::new(move |mut tx| {
        let (started, release) = (started.clone(), release.clone());
        Box::pin(async move {
            hold_open(&mut tx).await;
            started.notify_one();
            release.notified().await;
            tx.commit().await
        })
    })
}

/// Reports the reply lost at once. The transaction stays open until `release`, then lands or rolls back.
fn lost_reply(started: Arc<Notify>, release: Arc<Notify>, lands: bool) -> CommitSeam {
    Arc::new(move |mut tx| {
        let (started, release) = (started.clone(), release.clone());
        Box::pin(async move {
            hold_open(&mut tx).await;
            started.notify_one();
            tokio::spawn(async move {
                release.notified().await;
                if lands {
                    tx.commit().await.unwrap();
                } else {
                    tx.rollback().await.unwrap();
                }
            });
            Err(sqlx::Error::Io(io::Error::from(io::ErrorKind::BrokenPipe)))
        })
    })
}

/// Waits until the re-read of a lost commit hangs on the open transaction.
async fn wait_for_re_read(pool: &PgPool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting == 1 {
            return;
        }
        assert!(Instant::now() < deadline, "nothing waited on a lock");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Breaks the connection of the waiting re-read, as when the database restarts.
async fn break_re_read(pool: &PgPool) {
    wait_for_re_read(pool).await;
    let broken: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
         WHERE datname = current_database() AND wait_event_type = 'Lock') broken",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(broken, 1);
}

struct Lost {
    release: Arc<Notify>,
    wake: Arc<Notify>,
    restoring: JoinHandle<Result<Restored, ApiError>>,
}

/// Starts a restore whose commit reply is lost and waits until the seam holds the transaction.
async fn restore_with_lost_reply(rig: &Rig, lands: bool) -> Lost {
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let wake = Arc::new(Notify::new());
    let store = store(&rig.db.pool)
        .with_outbox_wake(wake.clone())
        .with_commit_seam_for_test(lost_reply(started.clone(), release.clone(), lands));
    let restoring = rig.start(store);
    wait(&started).await;
    Lost {
        release,
        wake,
        restoring,
    }
}

fn assert_retry_later(result: Result<Restored, ApiError>) {
    let err = result.expect_err("the restore has no result to report");
    assert_eq!(err.code(), ErrorCode::Unavailable);
    assert_eq!(err.retry_after(), Some(RETRY_AFTER_SECONDS));
}

async fn woken(wake: &Notify, within: Duration) -> bool {
    tokio::time::timeout(within, wake.notified()).await.is_ok()
}

#[tokio::test]
async fn an_unsettled_restore_that_lands_later_closes_the_old_room_and_wakes_the_outbox() {
    let mut rig = Rig::new().await;
    let lost = restore_with_lost_reply(&rig, true).await;
    break_re_read(&rig.db.pool).await;
    assert_retry_later(lost.restoring.await.unwrap());
    // The merge slot is free while the questions go on.
    assert_eq!(rig.permits.available_permits(), 1);
    rig.expect_open(200).await;

    lost.release.notify_one();
    rig.expect_replaced_close().await;
    assert!(woken(&lost.wake, Duration::from_secs(5)).await);
    rig.finish().await;
}

#[tokio::test]
async fn an_unsettled_restore_that_rolled_back_closes_nothing() {
    let mut rig = Rig::new().await;
    let lost = restore_with_lost_reply(&rig, false).await;
    break_re_read(&rig.db.pool).await;
    assert_retry_later(lost.restoring.await.unwrap());

    lost.release.notify_one();
    // Long enough for the first repeated question, after 1 s.
    rig.expect_open(3_000).await;
    assert!(!woken(&lost.wake, Duration::from_millis(10)).await);
    assert_eq!(rig.stored().await.0, 1);
    rig.finish().await;
}

#[tokio::test]
async fn a_lost_reply_of_a_commit_that_rolled_back_answers_retry_and_closes_nothing() {
    let mut rig = Rig::new().await;
    let lost = restore_with_lost_reply(&rig, false).await;
    wait_for_re_read(&rig.db.pool).await;
    lost.release.notify_one();
    assert_retry_later(lost.restoring.await.unwrap());

    rig.expect_open(500).await;
    assert!(!woken(&lost.wake, Duration::from_millis(10)).await);
    assert_eq!(rig.stored().await.0, 1);
    rig.finish().await;
}

#[tokio::test]
async fn a_dropped_request_still_closes_the_old_room_when_the_commit_lands() {
    let mut rig = Rig::new().await;
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let store = store(&rig.db.pool)
        .with_commit_seam_for_test(slow_commit(started.clone(), release.clone()));
    let request = rig.start(store);
    wait(&started).await;
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    rig.expect_open(200).await;

    release.notify_one();
    rig.expect_replaced_close().await;
    assert_eq!(rig.stored().await.0, 2);
    rig.finish().await;
}

#[tokio::test]
async fn a_refused_restore_closes_no_socket() {
    let mut rig = Rig::new().await;
    let refused = rig.restore(store(&rig.db.pool), 2).run(Allow).await;
    assert_eq!(refused.unwrap_err().code(), ErrorCode::Conflict);
    rig.expect_open(500).await;
    rig.finish().await;
}

#[tokio::test]
async fn with_every_merge_slot_held_the_restore_writes_nothing() {
    let mut rig = Rig::new().await;
    let before = rig.stored().await;
    let held = Arc::clone(&rig.permits).acquire_owned().await.unwrap();
    assert_retry_later(rig.restore(store(&rig.db.pool), 1).run(Allow).await);
    assert_eq!(rig.stored().await, before);
    rig.expect_open(200).await;
    drop(held);
    rig.finish().await;
}
