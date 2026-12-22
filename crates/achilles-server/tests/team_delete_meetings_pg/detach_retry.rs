//! Team delete retry timing: a quick retryable detach failure is retried, one landing at
//! the 5 s limit is not. Split from the parent file by responsibility to keep both under
//! the size limit.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64};

use achilles_core::team_space::{TeamSpaceError, TeamSpaceProvisioner, TeamSpaceRequest};

use super::*;

/// A Space provisioner whose detach fails retryably a chosen number of times, moving the
/// fake clock forward by `advance_ms` on each failure so a test sets when the failure lands.
struct FlakyDetachSpace {
    failures_left: AtomicUsize,
    advance_ms: u64,
    offset_ms: Arc<AtomicU64>,
    detach_calls: AtomicUsize,
}

impl TeamSpaceProvisioner<PgConnection> for FlakyDetachSpace {
    fn create_team_space<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _req: &'a TeamSpaceRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<Uuid>, TeamSpaceError>> {
        Box::pin(async { Ok(None) })
    }

    fn detach_team_space<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
        _actor: &'a achilles_core::workspace_hooks::HookActor,
    ) -> BoxFuture<'a, Result<(), TeamSpaceError>> {
        Box::pin(async move {
            self.detach_calls.fetch_add(1, Ordering::SeqCst);
            if self.failures_left.load(Ordering::SeqCst) > 0 {
                self.failures_left.fetch_sub(1, Ordering::SeqCst);
                self.offset_ms.fetch_add(self.advance_ms, Ordering::SeqCst);
                return Err(TeamSpaceError {
                    message: "detach failed".to_owned(),
                    is_retryable: true,
                });
            }
            Ok(())
        })
    }
}

/// An event port with no events to remove, for deletes that only exercise detach.
struct NoEvents;

impl TeamEventsRemoval<PgConnection> for NoEvents {
    fn lock_team_events<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_team_events<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async { Ok(()) })
    }
}

fn team_svc_with_detach(
    pool: &PgPool,
    space: Arc<FlakyDetachSpace>,
    offset_ms: Arc<AtomicU64>,
) -> TeamService {
    team_svc(pool)
        .with_space_provisioner(space)
        .with_clock(Arc::new(move || {
            tokio::time::Instant::now() + Duration::from_millis(offset_ms.load(Ordering::SeqCst))
        }))
}

#[tokio::test]
async fn a_quick_retryable_detach_failure_retries_and_the_delete_succeeds() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "detachquick", &[&w.attendee]).await;
    let offset = Arc::new(AtomicU64::new(0));
    let space = Arc::new(FlakyDetachSpace {
        failures_left: AtomicUsize::new(1),
        advance_ms: 0,
        offset_ms: Arc::clone(&offset),
        detach_calls: AtomicUsize::new(0),
    });
    team_svc_with_detach(&db.pool, Arc::clone(&space), offset)
        .delete(&w.admin, team, &NoEvents)
        .await
        .unwrap();
    assert_eq!(
        space.detach_calls.load(Ordering::SeqCst),
        2,
        "the quick retryable detach failure ran a second attempt"
    );
    assert!(!team_exists(&db.pool, w.org, team).await);
    db.finish().await;
}

#[tokio::test]
async fn a_detach_failure_after_the_retry_limit_is_not_retried() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "detachlate", &[&w.attendee]).await;
    let offset = Arc::new(AtomicU64::new(0));
    let space = Arc::new(FlakyDetachSpace {
        failures_left: AtomicUsize::new(10),
        advance_ms: 5_000,
        offset_ms: Arc::clone(&offset),
        detach_calls: AtomicUsize::new(0),
    });
    let err = team_svc_with_detach(&db.pool, Arc::clone(&space), offset)
        .delete(&w.admin, team, &NoEvents)
        .await
        .unwrap_err();
    assert!(
        matches!(err, ContactsError::TeamSpace(ref cause) if cause.is_retryable),
        "got {err:?}"
    );
    assert_eq!(
        space.detach_calls.load(Ordering::SeqCst),
        1,
        "a failure landing at the 5 s limit earns no second attempt"
    );
    assert!(team_exists(&db.pool, w.org, team).await);
    db.finish().await;
}

/// An event port that, on its first lock, ends every other backend of this
/// test's database with `pg_terminate_backend` (a failover killing the
/// delete transaction's connection) and then delegates to the real port, so
/// the next statement on the dead connection fails for real.
struct TerminatingEvents {
    admin_pool: PgPool,
    inner: PgTeamEventsRemoval,
    fired: AtomicBool,
    lock_calls: AtomicUsize,
}

impl TeamEventsRemoval<PgConnection> for TerminatingEvents {
    fn lock_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move {
            self.lock_calls.fetch_add(1, Ordering::SeqCst);
            if !self.fired.swap(true, Ordering::SeqCst) {
                let mut admin = self
                    .admin_pool
                    .acquire()
                    .await
                    .map_err(|err| TeamEventsError {
                        message: err.to_string(),
                        is_retryable: false,
                    })?;
                let terminated: Vec<bool> = sqlx::query_scalar(
                    "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity \
                     WHERE datname = current_database() AND pid <> pg_backend_pid() \
                       AND backend_type = 'client backend'",
                )
                .fetch_all(&mut *admin)
                .await
                .map_err(|err| TeamEventsError {
                    message: err.to_string(),
                    is_retryable: false,
                })?;
                assert!(
                    !terminated.is_empty() && terminated.iter().all(|ended| *ended),
                    "every other backend of this database was terminated: {terminated:?}"
                );
            }
            self.inner.lock_team_events(conn, org_id, team_id).await
        })
    }

    fn remove_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move { self.inner.remove_team_events(conn, org_id, team_id).await })
    }
}

#[tokio::test]
async fn a_delete_whose_connection_is_terminated_mid_transaction_retries_and_succeeds() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "detachkill", &[&w.attendee]).await;
    let events = TerminatingEvents {
        admin_pool: db.pool.clone(),
        inner: PgTeamEventsRemoval::new(),
        fired: AtomicBool::new(false),
        lock_calls: AtomicUsize::new(0),
    };
    team_svc(&db.pool)
        .delete(&w.admin, team, &events)
        .await
        .unwrap();
    assert!(
        events.lock_calls.load(Ordering::SeqCst) >= 2,
        "the terminated first attempt ran a second attempt on a fresh connection"
    );
    // The pool may still hold a connection the terminator killed; a fresh
    // query can need one retry of its own before it answers.
    let mut exists = true;
    for _ in 0..20 {
        match sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM teams WHERE org_id = $1 AND id = $2",
        )
        .bind(w.org)
        .bind(team)
        .fetch_one(&db.pool)
        .await
        {
            Ok(n) => {
                exists = n == 1;
                break;
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
    assert!(!exists, "the retried delete removed the team exactly once");
    db.finish().await;
}
