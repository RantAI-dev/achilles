//! A purge attempt that gets its turn only after its call's deadline.

use super::*;

/// Holds the walk between its scheduled summary job and its first purge.
struct PausedGuard {
    release: Arc<AtomicBool>,
}

impl LegalHoldGuard<PgConnection> for PausedGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        _ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            while !self.release.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            Ok(Vec::new())
        })
    }
}

/// The summary job ran before the call's first purge, counted nothing and is done. The first
/// attempt then waits past the deadline: it must purge nothing, because a dropped walk would
/// leave that purge in no summary.
#[tokio::test]
async fn a_first_purge_that_starts_after_the_deadline_purges_nothing() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 2).await;

    let release = Arc::new(AtomicBool::new(false));
    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(PausedGuard {
            release: Arc::clone(&release),
        }))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let budget = Duration::from_secs(4);
    let started = std::time::Instant::now();
    let walk = tokio::spawn(async move {
        svc.empty_trash_within(&me, 500, None, budget)
            .await
            .unwrap()
    });
    let call_id: Uuid = loop {
        let found: Option<String> = sqlx::query_scalar(
            "SELECT payload->>'callId' FROM scheduled_jobs WHERE org_id = $1 AND kind = $2",
        )
        .bind(org_id)
        .bind(EMPTY_TRASH_SUMMARY_JOB_KIND)
        .fetch_optional(&pool)
        .await
        .unwrap();
        if let Some(found) = found {
            break found.parse().unwrap();
        }
        assert!(
            started.elapsed() < budget,
            "the walk never scheduled its job"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    run_summary_jobs(&pool, org_id).await;

    let mut blocker = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(i64::from_be_bytes(
            call_id.as_bytes()[8..].try_into().unwrap(),
        ))
        .execute(&mut *blocker)
        .await
        .unwrap();
    release.store(true, Ordering::Relaxed);
    assert!(
        wait_for_advisory_waiter(&pool, org_id, call_id).await,
        "the first attempt waits on the call's lock"
    );
    tokio::time::sleep((budget + Duration::from_millis(100)).saturating_sub(started.elapsed()))
        .await;
    blocker.commit().await.unwrap();

    let emptied = walk.await.unwrap();
    assert_eq!((emptied.purged_count, emptied.failed_count), (0, 0));
    assert!(emptied.has_more);
    assert_eq!(
        emptied.next_cursor, None,
        "the next call starts at the same row"
    );
    for id in ids {
        assert_eq!(asset_rows(&pool, org_id, id).await, 1);
    }

    pool.close().await;
    db.finish().await;
}
