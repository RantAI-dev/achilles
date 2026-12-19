//! Team delete retry timing: a quick retryable detach failure is retried, one landing at
//! the 5 s limit is not. Split from the parent file by responsibility to keep both under
//! the size limit.

use std::sync::Arc;
use std::sync::atomic::AtomicU64;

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
