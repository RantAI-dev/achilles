use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{BoxFuture, ContactPairHook, ContactPairHookError, OrgRole};
use achilles_contacts::external::{ContactId, ExternalContactService, RequestOutcome};
use achilles_contacts::{Caller, ContactsError};
use achilles_meetings::calls::{CallsContactPairHook, KIND_CONTACT_CLOSED};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgConnection, PgPool, Row};
use tokio::sync::Notify;
use uuid::Uuid;

#[path = "../../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::DbGuard;

struct TempDb {
    admin: PgPool,
    pool: PgPool,
    guard: DbGuard,
}

impl TempDb {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .expect("connect to TEST_DATABASE_URL");
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        // Tracked before the CREATE, so a panic before `finish` still drops the database.
        let mut guard = DbGuard::new(options.clone());
        guard.track(name.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create temp database");
        let db_url = options.database(&name).to_url_lossy().to_string();
        let out = super::migrate(&db_url);
        assert_eq!(out.status.code(), Some(0), "{}", super::text(&out.stderr));
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect(&db_url)
            .await
            .expect("connect to temp database");
        Self { admin, pool, guard }
    }

    async fn finish(self) {
        self.pool.close().await;
        let mut guard = self.guard;
        let failures = guard.drop_all(&self.admin).await;
        guard.disarm();
        // A failed drop here used to be ignored; keep that, but leave a trace.
        for (name, err) in &failures {
            eprintln!("dropping {name} failed: {err}");
        }
        self.admin.close().await;
    }
}

async fn seed_user_in_org(pool: &PgPool, org_name: &str, email: &str) -> (Uuid, Uuid) {
    let org_id = Uuid::now_v7();
    let user_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind(org_name)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO users (id, password_hash, display_name, status) \
         VALUES ($1, 'hash', $2, 'active')",
    )
    .bind(user_id)
    .bind(email)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user_id)
    .bind(email)
    .bind(email.to_lowercase())
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    (org_id, user_id)
}

fn caller(org_id: Uuid, user_id: Uuid) -> Caller {
    Caller {
        user_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    }
}

async fn make_accepted_pair(
    service: &ExternalContactService,
    alice: &Caller,
    alice_email: &str,
    bob: &Caller,
    bob_email: &str,
) -> (Uuid, Uuid) {
    let RequestOutcome::Created(outgoing) = service.request(alice, bob_email).await.unwrap() else {
        panic!("expected Created");
    };
    let RequestOutcome::Accepted(bob_row) = service.request(bob, alice_email).await.unwrap() else {
        panic!("expected Accepted");
    };
    (outgoing.id, bob_row.id)
}

type PairCall = ((Uuid, Uuid), (Uuid, Uuid));

#[derive(Clone, Default)]
struct RecordingPairHook {
    calls: Arc<Mutex<Vec<PairCall>>>,
    seen_statuses: Arc<Mutex<Vec<String>>>,
    committed: Arc<AtomicUsize>,
    fail: bool,
}

impl ContactPairHook for RecordingPairHook {
    fn pair_closed<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        a: (Uuid, Uuid),
        b: (Uuid, Uuid),
    ) -> BoxFuture<'a, Result<(), ContactPairHookError>> {
        Box::pin(async move {
            let status: Option<String> = sqlx::query_scalar(
                "SELECT status FROM contact_connections \
                 WHERE org_id = $1 AND user_id = $2 AND contact_org_id = $3 AND contact_user_id = $4",
            )
            .bind(a.0)
            .bind(a.1)
            .bind(b.0)
            .bind(b.1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| ContactPairHookError(e.to_string()))?;
            if let Some(status) = status {
                self.seen_statuses.lock().unwrap().push(status);
            }
            self.calls.lock().unwrap().push((a, b));
            if self.fail {
                return Err(ContactPairHookError("boom".to_owned()));
            }
            Ok(())
        })
    }

    fn committed(&self) {
        self.committed.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn block_fires_pair_hook_inside_tx_and_rollback_leaves_contact_unchanged() {
    let db = TempDb::new().await;
    let (org_a, alice_id) = seed_user_in_org(&db.pool, "Org A", "alice@a.test").await;
    let (org_b, bob_id) = seed_user_in_org(&db.pool, "Org B", "bob@b.test").await;
    let alice = caller(org_a, alice_id);
    let bob = caller(org_b, bob_id);

    let base_svc = ExternalContactService::new(db.pool.clone());
    let (alice_contact_id, _) =
        make_accepted_pair(&base_svc, &alice, "alice@a.test", &bob, "bob@b.test").await;

    // 1. Hook error fails the request and rolls back the block.
    let failing_hook = RecordingPairHook {
        fail: true,
        ..Default::default()
    };
    let failing_svc =
        ExternalContactService::new(db.pool.clone()).with_pair_hook(Arc::new(failing_hook.clone()));
    let err = failing_svc
        .block(&alice, ContactId::from(alice_contact_id))
        .await
        .unwrap_err();
    assert!(matches!(err, ContactsError::ContactPairHook(_)));
    assert_eq!(failing_hook.committed.load(Ordering::SeqCst), 0);

    let statuses: Vec<String> = sqlx::query_scalar(
        "SELECT status FROM contact_connections WHERE user_id IN ($1, $2) ORDER BY user_id",
    )
    .bind(alice_id)
    .bind(bob_id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(statuses, vec!["accepted", "accepted"]);

    // 2. Succeeding hook fires once inside the tx after the row changes and commits.
    let ok_hook = RecordingPairHook::default();
    let ok_svc =
        ExternalContactService::new(db.pool.clone()).with_pair_hook(Arc::new(ok_hook.clone()));
    ok_svc
        .block(&alice, ContactId::from(alice_contact_id))
        .await
        .unwrap();

    assert_eq!(
        *ok_hook.calls.lock().unwrap(),
        vec![((org_a, alice_id), (org_b, bob_id))]
    );
    assert_eq!(*ok_hook.seen_statuses.lock().unwrap(), vec!["blocked"]);
    assert_eq!(ok_hook.committed.load(Ordering::SeqCst), 1);

    db.finish().await;
}

#[tokio::test]
async fn remove_fires_pair_hook_only_for_accepted_not_pending_or_blocked() {
    let db = TempDb::new().await;
    let (org_a, alice_id) = seed_user_in_org(&db.pool, "Org A", "alice@a.test").await;
    let (org_b, bob_id) = seed_user_in_org(&db.pool, "Org B", "bob@b.test").await;
    let (org_c, carol_id) = seed_user_in_org(&db.pool, "Org C", "carol@c.test").await;
    let alice = caller(org_a, alice_id);
    let bob = caller(org_b, bob_id);
    let carol = caller(org_c, carol_id);

    let hook = RecordingPairHook::default();
    let svc = ExternalContactService::new(db.pool.clone()).with_pair_hook(Arc::new(hook.clone()));

    // 1. Cancel a pending request -> hook must NOT fire.
    let RequestOutcome::Created(pending) = svc.request(&alice, "bob@b.test").await.unwrap() else {
        panic!("expected Created");
    };
    svc.remove(&alice, ContactId::from(pending.id))
        .await
        .unwrap();
    assert!(hook.calls.lock().unwrap().is_empty());
    assert_eq!(hook.committed.load(Ordering::SeqCst), 0);

    // 2. Unblock (remove a blocked row) -> hook must NOT fire.
    let RequestOutcome::Created(incoming) = svc.request(&bob, "alice@a.test").await.unwrap() else {
        panic!("expected Created");
    };
    let alice_incoming_id: Uuid =
        sqlx::query_scalar("SELECT id FROM contact_connections WHERE org_id = $1 AND user_id = $2")
            .bind(org_a)
            .bind(alice_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_ne!(incoming.id, alice_incoming_id);
    svc.block(&alice, ContactId::from(alice_incoming_id))
        .await
        .unwrap();
    hook.calls.lock().unwrap().clear();
    hook.committed.store(0, Ordering::SeqCst);

    svc.remove(&alice, ContactId::from(alice_incoming_id))
        .await
        .unwrap();
    assert!(hook.calls.lock().unwrap().is_empty());
    assert_eq!(hook.committed.load(Ordering::SeqCst), 0);

    // 3. Remove an accepted contact -> hook MUST fire once.
    let (alice_carol_id, _) =
        make_accepted_pair(&svc, &alice, "alice@a.test", &carol, "carol@c.test").await;
    svc.remove(&alice, ContactId::from(alice_carol_id))
        .await
        .unwrap();
    assert_eq!(
        *hook.calls.lock().unwrap(),
        vec![((org_a, alice_id), (org_c, carol_id))]
    );
    assert_eq!(hook.committed.load(Ordering::SeqCst), 1);

    db.finish().await;
}

#[tokio::test]
async fn blocking_with_calls_hook_writes_job_in_blocker_org() {
    let db = TempDb::new().await;
    let (org_a, alice_id) = seed_user_in_org(&db.pool, "Org A", "alice@a.test").await;
    let (org_b, bob_id) = seed_user_in_org(&db.pool, "Org B", "bob@b.test").await;
    let alice = caller(org_a, alice_id);
    let bob = caller(org_b, bob_id);

    let wake = Arc::new(Notify::new());
    let svc = ExternalContactService::new(db.pool.clone())
        .with_pair_hook(Arc::new(CallsContactPairHook::with_wake(Arc::clone(&wake))));
    let (alice_contact_id, _) =
        make_accepted_pair(&svc, &alice, "alice@a.test", &bob, "bob@b.test").await;

    let notified = wake.notified();
    svc.block(&alice, ContactId::from(alice_contact_id))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_millis(100), notified)
        .await
        .expect("block should wake sweeper after commit");

    let row = sqlx::query(
        "SELECT org_id, kind, dedupe_key, payload \
         FROM scheduled_jobs WHERE kind = $1",
    )
    .bind(KIND_CONTACT_CLOSED)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<Uuid, _>("org_id").unwrap(), org_a);
    assert_eq!(
        row.try_get::<Option<String>, _>("dedupe_key").unwrap(),
        None
    );
    let mut payload = row.try_get::<serde_json::Value, _>("payload").unwrap();
    assert!(payload["closedAtUs"].take().as_i64().unwrap() > 0);
    assert_eq!(
        payload,
        serde_json::json!({
            "a": { "orgId": org_a, "userId": alice_id },
            "b": { "orgId": org_b, "userId": bob_id },
            "closedAtUs": null,
        })
    );

    db.finish().await;
}
