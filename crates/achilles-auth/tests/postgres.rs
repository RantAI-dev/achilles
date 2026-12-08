#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for the W1-2 auth service against a real PostgreSQL (plan behaviours 8 to 14,
//! 16, 18, 24, 25, 27 to 29). Needs `--features pg-tests` and `TEST_DATABASE_URL`;
//! `scripts/contract.sh` runs it.
//! Written by the lead before the build; do not edit to make them pass.

use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{
    AuthError, AuthService, AuthSettings, ClientInfo, InviteIssued, NewInvite, NewSession, OrgRole,
};
use achilles_core::config::DbConfig;
use achilles_core::mail::{MailError, MailKind, MailMessage, MailTransport};
use achilles_db::Db;
use uuid::Uuid;

const WEB: &str = "http://web.test";
const PASSWORD: &str = "correct horse battery";

#[derive(Default)]
struct Capture(Mutex<Vec<MailMessage>>);

impl MailTransport for Capture {
    fn send(
        &self,
        message: MailMessage,
    ) -> Pin<Box<dyn Future<Output = Result<(), MailError>> + Send + '_>> {
        self.0.lock().unwrap().push(message);
        Box::pin(async { Ok(()) })
    }
}

impl Capture {
    fn last(&self) -> MailMessage {
        self.0
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("a mail was sent")
    }
}

struct Fixture {
    db: Db,
    service: AuthService,
    mail: Arc<Capture>,
    org_id: Uuid,
}

async fn fixture() -> Fixture {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
    let db = Db::connect_lazy(&DbConfig {
        url,
        max_connections: 5,
        acquire_timeout: Duration::from_secs(5),
    })
    .unwrap();
    achilles_db::migrate(&db).await.unwrap();
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind("Auth Test Org")
        .execute(db.pool())
        .await
        .unwrap();
    let mail = Arc::new(Capture::default());
    let service = AuthService::new(
        db.pool().clone(),
        mail.clone(),
        AuthSettings {
            web_origin: WEB.to_owned(),
            session_ttl: Duration::from_secs(604_800),
            session_idle_timeout: Duration::from_secs(259_200),
        },
    );
    Fixture {
        db,
        service,
        mail,
        org_id,
    }
}

fn client(ip: &str) -> ClientInfo {
    ClientInfo {
        ip: ip.parse::<IpAddr>().unwrap(),
        user_agent: Some("auth-test".to_owned()),
    }
}

/// A fresh client IP, so the in-process limiter never couples two tests.
fn fresh_ip() -> String {
    let n = Uuid::now_v7().as_u128();
    format!("2001:db8::{:x}:{:x}", (n >> 16) & 0xffff, n & 0xffff)
}

fn unique_email() -> String {
    format!("user-{}@example.test", Uuid::now_v7().simple())
}

fn token_of(link: &str, prefix: &str) -> String {
    let token = link
        .strip_prefix(prefix)
        .unwrap_or_else(|| panic!("{link} does not start with {prefix}"));
    assert_eq!(token.len(), 43, "base64url of 32 bytes: {token}");
    assert!(
        token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "{token}"
    );
    token.to_owned()
}

fn field_codes(err: &AuthError) -> Vec<String> {
    match err {
        AuthError::InvalidInput(errors) => errors.iter().map(|e| e.field.clone()).collect(),
        other => panic!("expected InvalidInput, got {other:?}"),
    }
}

async fn invite(f: &Fixture, email: &str) -> (InviteIssued, String) {
    let issued = f
        .service
        .issue_invite(NewInvite {
            org_id: f.org_id,
            email: email.to_owned(),
            display_name: "Ada".to_owned(),
            role: OrgRole::Member,
            invited_by: None,
        })
        .await
        .unwrap();
    let mail = f.mail.last();
    assert_eq!(mail.kind, MailKind::Invite);
    let token = token_of(&mail.link, &format!("{WEB}/invite/"));
    (issued, token)
}

async fn active_user(f: &Fixture) -> (Uuid, String, NewSession) {
    let email = unique_email();
    let (issued, token) = invite(f, &email).await;
    let session = f
        .service
        .accept_invite(&token, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap();
    (issued.user_id, email, session)
}

#[tokio::test]
async fn invite_accept_login_me_and_logout() {
    let f = fixture().await;
    let given = format!("  Ada.{}@Example.TEST ", Uuid::now_v7().simple());
    let (issued, token) = invite(&f, &given).await;
    assert_eq!(f.mail.last().to, given.trim());

    let accepted = f
        .service
        .accept_invite(&token, PASSWORD, Some("  Ada L. "), &client(&fresh_ip()))
        .await
        .unwrap();
    assert_eq!(accepted.token.len(), 43);
    assert_eq!(accepted.me.user.id, issued.user_id);
    assert_eq!(accepted.me.user.email, given.trim());
    assert_eq!(accepted.me.user.display_name, "Ada L.");
    assert_eq!(accepted.me.organization.id, f.org_id);
    assert_eq!(accepted.me.organization.name, "Auth Test Org");
    assert_eq!(accepted.me.organization.role, OrgRole::Member);

    let hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(issued.user_id)
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert!(hash.starts_with("$argon2id$"), "{hash}");

    let ctx = f.service.authenticate(&accepted.token).await.unwrap();
    assert_eq!(ctx.user_id, issued.user_id);
    assert_eq!(ctx.org_id, f.org_id);
    assert_eq!(ctx.org_role, OrgRole::Member);
    let me = f.service.me(&ctx).await.unwrap();
    assert_eq!(me.user.id, issued.user_id);

    let again = f
        .service
        .accept_invite(&token, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert_eq!(field_codes(&again), vec!["/token".to_owned()]);

    let login = f
        .service
        .login(&given.to_uppercase(), PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap();
    assert_ne!(login.token, accepted.token);

    f.service.logout(&accepted.token).await.unwrap();
    assert!(matches!(
        f.service.authenticate(&accepted.token).await,
        Err(AuthError::Unauthenticated)
    ));
    assert!(f.service.authenticate(&login.token).await.is_ok());
    f.service.logout(&accepted.token).await.unwrap();
    f.service.logout("not-a-token").await.unwrap();
}

#[tokio::test]
async fn a_user_without_a_membership_cannot_sign_in() {
    // Characterization test, not a proof of the race fix: it pins how the joined login read
    // treats a user with no active membership (refused as unauthenticated).
    let f = fixture().await;
    let (user_id, email, _session) = active_user(&f).await;
    sqlx::query("DELETE FROM org_members WHERE user_id = $1")
        .bind(user_id)
        .execute(f.db.pool())
        .await
        .unwrap();
    let err = f
        .service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert!(matches!(err, AuthError::Unauthenticated), "{err:?}");
}

/// Creates a second organization for a user to belong to.
async fn other_org(f: &Fixture) -> Uuid {
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind("Other Org")
        .execute(f.db.pool())
        .await
        .unwrap();
    org_id
}

/// Adds a membership for `user_id` in `org_id` with an explicit `created_at`, so the login's
/// ordering by oldest membership is deterministic.
async fn add_membership(f: &Fixture, user_id: Uuid, org_id: Uuid, age_minutes: i64) {
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role, created_at) \
         VALUES ($1, $2, $3, 'member', now() - ($4 * interval '1 minute'))",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user_id)
    .bind(age_minutes)
    .execute(f.db.pool())
    .await
    .unwrap();
}

#[tokio::test]
async fn login_signs_into_the_oldest_of_two_memberships() {
    let f = fixture().await;
    let (user_id, email, _session) = active_user(&f).await;
    // A second membership, older than the invite one: the login must pick it.
    let other = other_org(&f).await;
    add_membership(&f, user_id, other, 2).await;
    let login = f
        .service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap();
    assert_eq!(login.me.organization.id, other);
}

#[tokio::test]
async fn a_deactivated_oldest_membership_yields_the_next_one() {
    let f = fixture().await;
    let (user_id, email, session) = active_user(&f).await;
    assert_eq!(session.me.organization.id, f.org_id);
    // An older second membership, then deactivate it: the login falls back to the invite org.
    let other = other_org(&f).await;
    add_membership(&f, user_id, other, 2).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE user_id = $1 AND org_id = $2")
        .bind(user_id)
        .bind(other)
        .execute(f.db.pool())
        .await
        .unwrap();
    let login = f
        .service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap();
    assert_eq!(login.me.organization.id, f.org_id);
}

#[tokio::test]
async fn a_user_with_only_a_deactivated_membership_cannot_sign_in() {
    let f = fixture().await;
    let (user_id, email, _session) = active_user(&f).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE user_id = $1")
        .bind(user_id)
        .execute(f.db.pool())
        .await
        .unwrap();
    let err = f
        .service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert!(matches!(err, AuthError::Unauthenticated), "{err:?}");
}

#[tokio::test]
async fn an_email_can_be_invited_once() {
    let f = fixture().await;
    let email = unique_email();
    invite(&f, &email).await;
    let err = f
        .service
        .issue_invite(NewInvite {
            org_id: f.org_id,
            email: format!(" {} ", email.to_uppercase()),
            display_name: "Twin".to_owned(),
            role: OrgRole::Member,
            invited_by: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, AuthError::EmailTaken), "{err:?}");
}

#[tokio::test]
async fn password_policy_runs_before_the_token_is_used() {
    let f = fixture().await;
    let (_, token) = invite(&f, &unique_email()).await;
    let short = f
        .service
        .accept_invite(&token, "short", None, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert_eq!(field_codes(&short), vec!["/password".to_owned()]);
    let long = "x".repeat(129);
    let long = f
        .service
        .accept_invite(&token, &long, None, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert_eq!(field_codes(&long), vec!["/password".to_owned()]);
    f.service
        .accept_invite(&token, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_deactivated_invitee_cannot_accept() {
    let f = fixture().await;
    let (issued, token) = invite(&f, &unique_email()).await;
    sqlx::query("UPDATE users SET status = 'deactivated' WHERE id = $1")
        .bind(issued.user_id)
        .execute(f.db.pool())
        .await
        .unwrap();
    let err = f
        .service
        .accept_invite(&token, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert_eq!(field_codes(&err), vec!["/token".to_owned()]);
    let status: String = sqlx::query_scalar("SELECT status FROM users WHERE id = $1")
        .bind(issued.user_id)
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert_eq!(status, "deactivated");
}

#[tokio::test]
async fn an_invite_token_is_used_once_under_concurrency() {
    let f = fixture().await;
    let (_, token) = invite(&f, &unique_email()).await;
    // Hoisted: temporaries inside tokio::join! arguments are dropped before the futures poll.
    let first = client(&fresh_ip());
    let second = client(&fresh_ip());
    let (a, b) = tokio::join!(
        f.service.accept_invite(&token, PASSWORD, None, &first),
        f.service.accept_invite(&token, PASSWORD, None, &second),
    );
    assert_eq!(
        usize::from(a.is_ok()) + usize::from(b.is_ok()),
        1,
        "{a:?} {b:?}"
    );
}

#[tokio::test]
async fn wrong_credentials_are_one_unauthenticated() {
    let f = fixture().await;
    let (_, email, _) = active_user(&f).await;
    for (who, password) in [
        (email.as_str(), "wrong password here"),
        ("nobody-here@example.test", PASSWORD),
    ] {
        let err = f
            .service
            .login(who, password, &client(&fresh_ip()))
            .await
            .unwrap_err();
        assert!(matches!(err, AuthError::Unauthenticated), "{err:?}");
    }
    let invited = unique_email();
    invite(&f, &invited).await;
    let err = f
        .service
        .login(&invited, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert!(matches!(err, AuthError::Unauthenticated), "{err:?}");
}

#[tokio::test]
async fn password_reset_replaces_the_password_and_revokes_sessions() {
    let f = fixture().await;
    let (user_id, email, session) = active_user(&f).await;
    f.service.issue_password_reset(user_id, None).await.unwrap();
    let mail = f.mail.last();
    assert_eq!(mail.kind, MailKind::PasswordReset);
    assert_eq!(mail.to, email);
    let token = token_of(&mail.link, &format!("{WEB}/reset-password/"));

    let new_password = "a different long password";
    f.service
        .confirm_password_reset(&token, new_password, &client(&fresh_ip()))
        .await
        .unwrap();
    assert!(matches!(
        f.service.authenticate(&session.token).await,
        Err(AuthError::Unauthenticated)
    ));
    assert!(matches!(
        f.service
            .login(&email, PASSWORD, &client(&fresh_ip()))
            .await,
        Err(AuthError::Unauthenticated)
    ));
    f.service
        .login(&email, new_password, &client(&fresh_ip()))
        .await
        .unwrap();
    let reuse = f
        .service
        .confirm_password_reset(&token, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert_eq!(field_codes(&reuse), vec!["/token".to_owned()]);
}

#[tokio::test]
async fn a_new_reset_link_cancels_the_previous_one() {
    let f = fixture().await;
    let (user_id, _, _) = active_user(&f).await;
    f.service.issue_password_reset(user_id, None).await.unwrap();
    let first = token_of(&f.mail.last().link, &format!("{WEB}/reset-password/"));
    f.service.issue_password_reset(user_id, None).await.unwrap();
    let err = f
        .service
        .confirm_password_reset(&first, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap_err();
    assert_eq!(field_codes(&err), vec!["/token".to_owned()]);
}

#[tokio::test]
async fn reset_is_only_issued_for_active_users() {
    let f = fixture().await;
    let (issued, _) = invite(&f, &unique_email()).await;
    assert!(matches!(
        f.service.issue_password_reset(issued.user_id, None).await,
        Err(AuthError::NotFound)
    ));
    assert!(matches!(
        f.service.issue_password_reset(Uuid::now_v7(), None).await,
        Err(AuthError::NotFound)
    ));
}

#[tokio::test]
async fn expired_idle_and_deactivated_sessions_are_rejected() {
    let f = fixture().await;
    for update in [
        "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1",
        "UPDATE sessions SET last_seen_at = now() - interval '259201 seconds' WHERE user_id = $1",
        "UPDATE users SET status = 'deactivated' WHERE id = $1",
        "DELETE FROM org_members WHERE user_id = $1",
    ] {
        let (user_id, _, session) = active_user(&f).await;
        assert!(f.service.authenticate(&session.token).await.is_ok());
        sqlx::query(update)
            .bind(user_id)
            .execute(f.db.pool())
            .await
            .unwrap();
        assert!(
            matches!(
                f.service.authenticate(&session.token).await,
                Err(AuthError::Unauthenticated)
            ),
            "{update}"
        );
    }
}

#[tokio::test]
async fn ten_failures_lock_an_email_for_any_ip() {
    let f = fixture().await;
    let (_, email, _) = active_user(&f).await;
    for _ in 0..10 {
        let err = f
            .service
            .login(&email, "wrong password here", &client(&fresh_ip()))
            .await
            .unwrap_err();
        assert!(matches!(err, AuthError::Unauthenticated), "{err:?}");
    }
    match f
        .service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
    {
        Err(AuthError::RateLimited {
            retry_after_seconds,
        }) => assert!((1..=900).contains(&retry_after_seconds)),
        other => panic!("expected RateLimited, got {other:?}"),
    }
}

#[tokio::test]
async fn a_success_clears_the_email_count() {
    let f = fixture().await;
    let (_, email, _) = active_user(&f).await;
    for _ in 0..9 {
        let _ = f
            .service
            .login(&email, "wrong password here", &client(&fresh_ip()))
            .await;
    }
    f.service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap();
    for _ in 0..9 {
        let _ = f
            .service
            .login(&email, "wrong password here", &client(&fresh_ip()))
            .await;
    }
    f.service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap();
}

#[tokio::test]
async fn thirty_failures_lock_an_ip_but_not_others() {
    let f = fixture().await;
    let (_, email, _) = active_user(&f).await;
    let ip = fresh_ip();
    for _ in 0..30 {
        let err = f
            .service
            .login(&unique_email(), PASSWORD, &client(&ip))
            .await
            .unwrap_err();
        assert!(matches!(err, AuthError::Unauthenticated), "{err:?}");
    }
    assert!(matches!(
        f.service.login(&email, PASSWORD, &client(&ip)).await,
        Err(AuthError::RateLimited { .. })
    ));
    f.service
        .login(&email, PASSWORD, &client(&fresh_ip()))
        .await
        .unwrap();
}

// W2-8 resend invite, written by the lead before the build.

async fn resend(f: &Fixture, user_id: Uuid) -> Result<String, AuthError> {
    let mut tx = f.db.pool().begin().await.unwrap();
    let prepared = f
        .service
        .prepare_invite_resend(&mut tx, user_id, None)
        .await?;
    tx.commit().await.unwrap();
    f.service.deliver_invite(prepared).await.unwrap();
    let mail = f.mail.last();
    assert_eq!(mail.kind, MailKind::Invite);
    Ok(token_of(&mail.link, &format!("{WEB}/invite/")))
}

#[tokio::test]
async fn a_resent_invite_replaces_every_earlier_link() {
    let f = fixture().await;
    let email = unique_email();
    let (issued, first) = invite(&f, &email).await;
    let second = resend(&f, issued.user_id).await.unwrap();
    assert_ne!(first, second);
    let third = resend(&f, issued.user_id).await.unwrap();

    for stale in [&first, &second] {
        let err = f
            .service
            .accept_invite(stale, PASSWORD, None, &client(&fresh_ip()))
            .await
            .unwrap_err();
        assert_eq!(field_codes(&err), vec!["/token".to_owned()]);
    }
    let session = f
        .service
        .accept_invite(&third, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap();
    assert_eq!(session.me.user.id, issued.user_id);

    let unused: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM auth_tokens WHERE user_id = $1 AND kind = 'invite' AND consumed_at IS NULL",
    )
    .bind(issued.user_id)
    .fetch_one(f.db.pool())
    .await
    .unwrap();
    assert_eq!(unused, 0);
}

#[tokio::test]
async fn a_resent_invite_gets_a_fresh_seven_day_expiry() {
    let f = fixture().await;
    let (issued, _) = invite(&f, &unique_email()).await;
    sqlx::query("UPDATE auth_tokens SET expires_at = now() - interval '1 day' WHERE user_id = $1")
        .bind(issued.user_id)
        .execute(f.db.pool())
        .await
        .unwrap();
    let token = resend(&f, issued.user_id).await.unwrap();
    let days: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM expires_at - now())::float8 / 86400 FROM auth_tokens \
         WHERE user_id = $1 AND kind = 'invite' AND consumed_at IS NULL",
    )
    .bind(issued.user_id)
    .fetch_one(f.db.pool())
    .await
    .unwrap();
    assert!((6.99..=7.0).contains(&days), "{days}");
    f.service
        .accept_invite(&token, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_resend_is_only_for_invited_users() {
    let f = fixture().await;
    let (active, _, _) = active_user(&f).await;
    assert!(matches!(resend(&f, active).await, Err(AuthError::NotFound)));
    assert!(matches!(
        resend(&f, Uuid::now_v7()).await,
        Err(AuthError::NotFound)
    ));
}

#[tokio::test]
async fn the_fourth_resend_in_a_window_is_rate_limited_and_writes_nothing() {
    let f = fixture().await;
    let (issued, _) = invite(&f, &unique_email()).await;
    let mut last = String::new();
    for _ in 0..3 {
        last = resend(&f, issued.user_id).await.unwrap();
    }
    match resend(&f, issued.user_id).await {
        Err(AuthError::RateLimited {
            retry_after_seconds,
        }) => assert!(
            (1..=900).contains(&retry_after_seconds),
            "{retry_after_seconds}"
        ),
        other => panic!("expected RateLimited, got {other:?}"),
    }
    // The refused resend did not cancel the newest link.
    f.service
        .accept_invite(&last, PASSWORD, None, &client(&fresh_ip()))
        .await
        .unwrap();
}
