//! `OrgAdminService` rolls deactivate and reactivate back when the membership hook fails (W2-1
//! plan behaviour 14), and wakes the dispatcher only after a commit (W2-20). It lives here because
//! `scripts/contract.sh` runs this crate's `postgres` target.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use super::pg::TestDb;
use achilles_auth::{
    AuthService, AuthSettings, BoxFuture, CompositeMembershipHook, LogOnly, MembershipHook,
    MembershipHookError, OrgRole,
};
use achilles_contacts::admin::OrgAdminService;
use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_message::ChatMembershipHook;
use sqlx::PgConnection;
use tokio::sync::Notify;
use uuid::Uuid;

#[derive(Default)]
struct FailingHook {
    committed: AtomicUsize,
}

impl MembershipHook for FailingHook {
    fn membership_changed<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _org_id: Uuid,
        _user_id: Uuid,
        _is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>> {
        Box::pin(async { Err(MembershipHookError("simulated hook failure".to_owned())) })
    }

    fn committed(&self) {
        self.committed.fetch_add(1, Ordering::SeqCst);
    }
}

/// An org with an owner and a member; returns `(org_id, owner_id, member_id)`.
async fn seed_org(db: &TestDb, org_name: &str) -> (Uuid, Uuid, Uuid) {
    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let member_id = Uuid::now_v7();

    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind(org_name)
        .execute(&db.pool)
        .await
        .unwrap();

    for (uid, name, role, email) in [
        (
            owner_id,
            "Owner",
            "owner",
            &format!("owner@{org_name}.test"),
        ),
        (
            member_id,
            "Member",
            "member",
            &format!("member@{org_name}.test"),
        ),
    ] {
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(uid)
        .bind(name)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
             VALUES ($1, $2, $3, $3, true)",
        )
        .bind(Uuid::now_v7())
        .bind(uid)
        .bind(email)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(uid)
            .bind(role)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    (org_id, owner_id, member_id)
}

#[tokio::test]
async fn deactivate_and_reactivate_roll_back_when_membership_hook_fails() {
    let db = TestDb::new().await;
    let (org_id, owner_id, member_id) = seed_org(&db, "hookorg").await;

    let hook = Arc::new(FailingHook::default());
    let admin = admin_service(&db, Arc::clone(&hook) as Arc<dyn MembershipHook>);
    let caller = owner(org_id, owner_id);

    // Failing hook during deactivate_user rolls back deactivation and audit rows.
    let err = admin.deactivate_user(&caller, member_id).await.unwrap_err();
    assert!(matches!(err, ContactsError::MembershipHook(_)), "{err:?}");
    let api_err = ApiError::from(err);
    assert_eq!(api_err.status(), 500);
    assert_eq!(api_err.code(), ErrorCode::Internal);

    let deactivated_at_is_null: bool = sqlx::query_scalar(
        "SELECT deactivated_at IS NULL FROM org_members WHERE org_id = $1 AND user_id = $2",
    )
    .bind(org_id)
    .bind(member_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(deactivated_at_is_null);
    let deactivate_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'member.deactivated'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(deactivate_audits, 0);

    // Manually mark deactivated and verify failing hook during reactivate_user rolls back too.
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(member_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let err = admin.reactivate_user(&caller, member_id).await.unwrap_err();
    assert!(matches!(err, ContactsError::MembershipHook(_)), "{err:?}");

    let still_deactivated: bool = sqlx::query_scalar(
        "SELECT deactivated_at IS NOT NULL FROM org_members WHERE org_id = $1 AND user_id = $2",
    )
    .bind(org_id)
    .bind(member_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(still_deactivated);
    let reactivate_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'member.reactivated'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(reactivate_audits, 0);
    assert_eq!(
        hook.committed.load(Ordering::SeqCst),
        0,
        "a rolled-back change woke the dispatcher"
    );

    db.finish().await;
}

fn admin_service(db: &TestDb, hook: Arc<dyn MembershipHook>) -> OrgAdminService {
    let auth = Arc::new(AuthService::new(
        db.pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: "http://web.allowed.test".to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    OrgAdminService::new(db.pool.clone(), auth, hook)
}

fn owner(org_id: Uuid, user_id: Uuid) -> Caller {
    Caller {
        user_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    }
}

#[tokio::test]
async fn deactivate_and_reactivate_wake_the_dispatcher_after_commit() {
    let db = TestDb::new().await;
    let (org_id, owner_id, member_id) = seed_org(&db, "wakeorg").await;
    let wake = Arc::new(Notify::new());
    let admin = admin_service(
        &db,
        Arc::new(ChatMembershipHook::with_wake(Arc::clone(&wake))),
    );
    let caller = owner(org_id, owner_id);

    for active in [false, true] {
        if active {
            admin.reactivate_user(&caller, member_id).await.unwrap();
        } else {
            admin.deactivate_user(&caller, member_id).await.unwrap();
        }
        // notify_one stores a permit, so a wake sent before this line is still seen here.
        tokio::time::timeout(Duration::from_secs(1), wake.notified())
            .await
            .unwrap_or_else(|_| panic!("no dispatcher wake after the change to active={active}"));
        let stored: bool = sqlx::query_scalar(
            "SELECT deactivated_at IS NULL FROM org_members WHERE org_id = $1 AND user_id = $2",
        )
        .bind(org_id)
        .bind(member_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(
            stored, active,
            "the wake came before the change was visible"
        );
    }

    db.finish().await;
}

/// Counts the calls it gets; never fails.
#[derive(Default)]
struct CountingHook {
    changed: AtomicUsize,
    committed: AtomicUsize,
}

impl MembershipHook for CountingHook {
    fn membership_changed<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _org_id: Uuid,
        _user_id: Uuid,
        _is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>> {
        self.changed.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn committed(&self) {
        self.committed.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn a_composite_hook_runs_every_hook_in_order_and_one_failure_rolls_back_them_all() {
    let db = TestDb::new().await;
    let (org_id, owner_id, member_id) = seed_org(&db, "compositeorg").await;
    let caller = owner(org_id, owner_id);
    let outbox_rows = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM outbox_events WHERE org_id = $1")
            .bind(org_id)
            .fetch_one(&db.pool)
            .await
            .unwrap()
    };
    let before = outbox_rows().await;

    // The chat hook writes its rows, then a later hook fails: nothing of the change is kept, and
    // the hook after the failing one is never asked.
    let after_failure = Arc::new(CountingHook::default());
    let failing = CompositeMembershipHook::new()
        .with(Arc::new(ChatMembershipHook::default()))
        .with(Arc::new(FailingHook::default()))
        .with(Arc::clone(&after_failure) as Arc<dyn MembershipHook>);
    let admin = admin_service(&db, Arc::new(failing));
    let err = admin.deactivate_user(&caller, member_id).await.unwrap_err();
    assert!(matches!(err, ContactsError::MembershipHook(_)), "{err:?}");
    assert_eq!(outbox_rows().await, before);
    assert_eq!(after_failure.changed.load(Ordering::SeqCst), 0);
    assert_eq!(after_failure.committed.load(Ordering::SeqCst), 0);

    // Both hooks run and both hear the commit.
    let (first, second) = (
        Arc::new(CountingHook::default()),
        Arc::new(CountingHook::default()),
    );
    let both = CompositeMembershipHook::new()
        .with(Arc::clone(&first) as Arc<dyn MembershipHook>)
        .with(Arc::clone(&second) as Arc<dyn MembershipHook>);
    admin_service(&db, Arc::new(both))
        .deactivate_user(&caller, member_id)
        .await
        .unwrap();
    for hook in [&first, &second] {
        assert_eq!(hook.changed.load(Ordering::SeqCst), 1);
        assert_eq!(hook.committed.load(Ordering::SeqCst), 1);
    }

    db.finish().await;
}
