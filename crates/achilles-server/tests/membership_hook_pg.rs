#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL tests for `OrgAdminService` membership hook rollback (plan behaviour 14).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{
    AuthService, AuthSettings, BoxFuture, LogOnly, MembershipHook, MembershipHookError, OrgRole,
};
use achilles_contacts::admin::OrgAdminService;
use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use pg::TestDb;
use sqlx::PgConnection;
use uuid::Uuid;

struct FailingHook;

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
}

#[tokio::test]
async fn deactivate_and_reactivate_roll_back_when_membership_hook_fails() {
    let db = TestDb::new().await;
    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let member_id = Uuid::now_v7();

    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'HookOrg')")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    for (uid, name, role, email) in [
        (owner_id, "Owner", "owner", "owner@hook.test"),
        (member_id, "Member", "member", "member@hook.test"),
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

    let auth = Arc::new(AuthService::new(
        db.pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: "http://web.allowed.test".to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let admin = OrgAdminService::new(db.pool.clone(), auth, Arc::new(FailingHook));
    let caller = Caller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };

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

    db.finish().await;
}
