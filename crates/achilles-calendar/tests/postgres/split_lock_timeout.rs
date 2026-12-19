//! A `following` split retries once when a lock timeout hits its provision, its
//! locked read, its exceptions read or its open check, and still links the new
//! series. Two provision timeouts in a row leave the new series without a link,
//! and the split still answers success. The provision and open-check wrappers
//! answer the text PostgreSQL's 55P03 carries. The lock tests hold a real row
//! lock across the first try, so the wait is the transaction's 5 s timeout.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use achilles_calendar::{EditTarget, EventService, UpdateEvent};
use achilles_core::meetings::{
    BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner, MeetingOpenCheck,
    ProvisionConferenceRequest,
};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

use super::occurrence_conference::{
    FakeProvisioner, OCC, linked_series, meeting_id_of, member, row_conference,
};
use super::pg::TestDb;
use super::setup_org_and_users;

/// Forwards to the fake provisioner, except that the next `failures` provision
/// calls fail with a lock-timeout internal error.
struct FailProvisioner {
    inner: Arc<FakeProvisioner>,
    failures: AtomicUsize,
}

impl FailProvisioner {
    fn new(inner: Arc<FakeProvisioner>) -> Self {
        Self {
            inner,
            failures: AtomicUsize::new(0),
        }
    }

    fn fail_next(&self, count: usize) {
        self.failures.store(count, Ordering::SeqCst);
    }
}

impl ConferenceProvisioner for FailProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            if self.failures.load(Ordering::SeqCst) > 0 {
                self.failures.fetch_sub(1, Ordering::SeqCst);
                return Err(ConferenceError::Internal {
                    message:
                        "error returned from database: canceling statement due to lock timeout"
                            .to_owned(),
                    retry: achilles_core::error::RetryClass::TimedOut,
                });
            }
            self.inner.provision(request).await
        })
    }

    fn cancel<'a>(
        &'a self,
        org_id: uuid::Uuid,
        meeting_id: uuid::Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.cancel(org_id, meeting_id)
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: uuid::Uuid,
        meeting_id: uuid::Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.event_cancelled(org_id, meeting_id)
    }
}

fn keep_link_split(at: usize) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("following".to_owned()),
        instance_start: Some(OCC[at].to_owned()),
        title: Some(Some("Part two".to_owned())),
        ..Default::default()
    }
}

/// One linked weekly series split at the third occurrence; the wrapper fails
/// `failures` provisions from the split on, and the new master's stored
/// conference is returned. The split update itself must always succeed.
async fn split_with_failures(failures: usize) -> Option<serde_json::Value> {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let wrapper = Arc::new(FailProvisioner::new(Arc::new(FakeProvisioner::new())));
    let svc = EventService::new(db.pool.clone()).with_conference(wrapper.clone());
    let (master, _master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    wrapper.fail_next(failures);
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    let stored = row_conference(&db.pool, org_id, new_master.id).await;
    assert_eq!(
        new_master.conference, stored,
        "the split answer names the stored link"
    );
    db.finish().await;
    stored
}

#[tokio::test]
async fn split_retries_once_after_a_lock_timeout_and_links_the_new_series() {
    let stored = split_with_failures(1)
        .await
        .expect("one lock-timeout failure still links the new series");
    let _meeting = meeting_id_of(&Some(stored));
}

#[tokio::test]
async fn split_with_two_lock_timeouts_answers_without_a_link() {
    assert_eq!(
        split_with_failures(2).await,
        None,
        "two lock-timeout failures leave the new series without a link"
    );
}

/// Forwards to the fake provisioner, except that once armed its first provision
/// call takes a real row lock — the new master row, or every exception row of
/// the new series — on its own connection and holds it until its second call
/// commits that connection. The first try's `begin_request` transaction then
/// waits out its 5 s lock timeout at the locked read, the second proceeds.
struct LockOnceProvisioner {
    inner: Arc<FakeProvisioner>,
    pool: PgPool,
    armed: AtomicBool,
    calls: AtomicUsize,
    lock_exception: bool,
    held: Mutex<Option<sqlx::pool::PoolConnection<sqlx::Postgres>>>,
}

impl LockOnceProvisioner {
    fn new(pool: PgPool, lock_exception: bool) -> Self {
        Self {
            inner: Arc::new(FakeProvisioner::new()),
            pool,
            armed: AtomicBool::new(false),
            calls: AtomicUsize::new(0),
            lock_exception,
            held: Mutex::new(None),
        }
    }

    fn arm(&self) {
        self.armed.store(true, Ordering::SeqCst);
    }

    async fn hold_lock(&self, new_master_id: Uuid) {
        let mut conn = self.pool.acquire().await.unwrap();
        sqlx::raw_sql(AssertSqlSafe("BEGIN".to_owned()))
            .execute(&mut *conn)
            .await
            .unwrap();
        if self.lock_exception {
            sqlx::query("SELECT id FROM calendar_events WHERE series_id = $1 FOR UPDATE")
                .bind(new_master_id)
                .execute(&mut *conn)
                .await
                .unwrap();
        } else {
            sqlx::query("SELECT id FROM calendar_events WHERE id = $1 FOR UPDATE")
                .bind(new_master_id)
                .execute(&mut *conn)
                .await
                .unwrap();
        }
        *self.held.lock().unwrap() = Some(conn);
    }

    async fn release(&self) {
        // Taken into a local first: a std guard must not live across the await below.
        let held = self.held.lock().unwrap().take();
        if let Some(mut conn) = held {
            sqlx::raw_sql(AssertSqlSafe("COMMIT".to_owned()))
                .execute(&mut *conn)
                .await
                .unwrap();
        }
    }
}

impl ConferenceProvisioner for LockOnceProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            if self.armed.load(Ordering::SeqCst) {
                match self.calls.fetch_add(1, Ordering::SeqCst) {
                    0 => self.hold_lock(request.calendar_event_id).await,
                    1 => self.release().await,
                    _ => {}
                }
            }
            self.inner.provision(request).await
        })
    }

    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.cancel(org_id, meeting_id)
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.event_cancelled(org_id, meeting_id)
    }
}

/// One linked weekly series split at the third occurrence behind a
/// `LockOnceProvisioner`. When `with_tombstone` holds, the occurrence after
/// the split point is cancelled first: the split re-parents that tombstone to
/// the new series, so it is a stored exception row of the new series. The split
/// update itself must always succeed, and the new master's stored conference
/// is returned.
async fn split_with_held_lock(
    lock_exception: bool,
    with_tombstone: bool,
) -> Option<serde_json::Value> {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let prov = Arc::new(LockOnceProvisioner::new(db.pool.clone(), lock_exception));
    let svc = EventService::new(db.pool.clone()).with_conference(prov.clone());
    let (master, _master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    if with_tombstone {
        svc.cancel_scoped(
            &owner,
            master.id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(OCC[3].to_owned()),
            },
        )
        .await
        .unwrap();
    }

    prov.arm();
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    // Ends the held lock when no second try ran, so the pool can close.
    prov.release().await;
    let stored = row_conference(&db.pool, org_id, new_master.id).await;
    assert_eq!(
        new_master.conference, stored,
        "the split answer names the stored link"
    );
    db.finish().await;
    stored
}

#[tokio::test]
async fn split_retries_after_the_locked_master_read_times_out() {
    let stored = split_with_held_lock(false, false)
        .await
        .expect("one locked-read timeout still links the new series");
    let _meeting = meeting_id_of(&Some(stored));
}

#[tokio::test]
async fn split_retries_after_the_exceptions_read_times_out() {
    let stored = split_with_held_lock(true, true)
        .await
        .expect("one exceptions-read timeout still links the new series");
    let _meeting = meeting_id_of(&Some(stored));
}

/// Answers the store guard `true`, except that the next `failures` checks fail
/// with a lock-timeout internal error: the text a real 55P03 carries through
/// `ConferenceError`.
struct FailOnceOpenCheck {
    failures: AtomicUsize,
}

impl FailOnceOpenCheck {
    fn fail_next(&self, count: usize) {
        self.failures.store(count, Ordering::SeqCst);
    }
}

impl MeetingOpenCheck<PgConnection> for FailOnceOpenCheck {
    fn is_open<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, ConferenceError>> {
        Box::pin(async move {
            if self.failures.load(Ordering::SeqCst) > 0 {
                self.failures.fetch_sub(1, Ordering::SeqCst);
                return Err(ConferenceError::Internal {
                    message:
                        "error returned from database: canceling statement due to lock timeout"
                            .to_owned(),
                    retry: achilles_core::error::RetryClass::TimedOut,
                });
            }
            Ok(true)
        })
    }
}

#[tokio::test]
async fn split_retries_after_the_open_check_times_out() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let check = Arc::new(FailOnceOpenCheck {
        failures: AtomicUsize::new(0),
    });
    let svc = EventService::new(db.pool.clone())
        .with_conference(Arc::new(FakeProvisioner::new()))
        .with_meeting_open_check(check.clone());
    let (master, _master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    check.fail_next(1);
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    let stored = row_conference(&db.pool, org_id, new_master.id).await;
    assert_eq!(
        new_master.conference, stored,
        "the split answer names the stored link"
    );
    let stored = stored.expect("one open-check timeout still links the new series");
    let _meeting = meeting_id_of(&Some(stored));
    db.finish().await;
}
