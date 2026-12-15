//! The first organization and its invited owner, for `achilles-server bootstrap` (W1-4 plan behaviours 36 to 39).

use std::fmt;

use achilles_audit::{Actor, AuditError, AuditEvent, Outcome};
use achilles_auth::{AuthError, AuthService, NewInvite, OrgRole, PreparedInvite, email};
use sqlx::PgPool;
use thiserror::Error;
use uuid::Uuid;

/// Why an organization and its initial owner are being created.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrgCreation {
    Bootstrap,
    Seed,
}

impl OrgCreation {
    const fn audit_action(self) -> &'static str {
        match self {
            Self::Bootstrap => "organization.bootstrapped",
            Self::Seed => "organization.seeded",
        }
    }
}

/// Result of bootstrapping the first organization and its invited owner.
/// `Debug` redacts `invite_link` because it carries the one-time invite token.
#[derive(Clone, PartialEq, Eq)]
pub struct BootstrapOutput {
    pub organization_id: Uuid,
    pub owner_user_id: Uuid,
    pub invite_link: String,
}

impl fmt::Debug for BootstrapOutput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BootstrapOutput")
            .field("organization_id", &self.organization_id)
            .field("owner_user_id", &self.owner_user_id)
            .field("invite_link", &"<redacted>")
            .finish()
    }
}

/// Errors produced while bootstrapping the first organization.
/// Display messages are single-line and safe to print directly to stderr.
#[derive(Debug, Error)]
pub enum BootstrapError {
    #[error("already bootstrapped")]
    AlreadyBootstrapped,
    #[error("{0}")]
    InvalidInput(&'static str),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("audit error: {0}")]
    Audit(#[from] AuditError),
    #[error("auth error: {0}")]
    Auth(AuthError),
}

impl From<AuthError> for BootstrapError {
    fn from(err: AuthError) -> Self {
        match err {
            AuthError::InvalidInput(_) => Self::InvalidInput("invalid owner email"),
            AuthError::EmailTaken => Self::InvalidInput("owner email is already taken"),
            other => Self::Auth(other),
        }
    }
}

/// Creates the first organization and an invited owner inside one transaction under a PostgreSQL
/// advisory lock. Never delivers mail; the caller prints the returned invite link.
pub async fn bootstrap(
    pool: &PgPool,
    auth: &AuthService,
    org_name: &str,
    owner_email: &str,
) -> Result<BootstrapOutput, BootstrapError> {
    let (org_name, trimmed_email, display_name) = validate_inputs(org_name, owner_email)?;

    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('achilles_bootstrap', 0))")
        .execute(&mut *tx)
        .await?;

    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM organizations)")
        .fetch_one(&mut *tx)
        .await?;
    if exists {
        return Err(BootstrapError::AlreadyBootstrapped);
    }

    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let prepared = create_org_with_owner(
        &mut tx,
        auth,
        OrgCreation::Bootstrap,
        org_id,
        org_name,
        owner_id,
        trimmed_email,
        &display_name,
    )
    .await?;

    tx.commit().await?;

    Ok(BootstrapOutput {
        organization_id: org_id,
        owner_user_id: prepared.user_id,
        invite_link: prepared.link,
    })
}

/// Creates an organization and its invited owner inside `tx` with caller-supplied ids and records
/// the system audit events (`organization.bootstrapped` or `organization.seeded`, then
/// `member.invited`).
///
/// seed-dev only (and `bootstrap`); HTTP handlers never call this.
#[allow(
    clippy::too_many_arguments,
    reason = "explicit domain fields shared by bootstrap and seed-dev"
)]
pub async fn create_org_with_owner(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    auth: &AuthService,
    kind: OrgCreation,
    org_id: Uuid,
    org_name: &str,
    owner_id: Uuid,
    owner_email: &str,
    owner_display_name: &str,
) -> Result<PreparedInvite, BootstrapError> {
    let org_name = validate_org_name(org_name)?;
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind(org_name)
        .execute(&mut **tx)
        .await?;

    let audit = achilles_audit::AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let prepared = auth
        .prepare_invite_with_id(
            tx,
            owner_id,
            NewInvite {
                org_id,
                email: owner_email.to_owned(),
                display_name: owner_display_name.to_owned(),
                role: OrgRole::Owner,
                invited_by: None,
            },
            &audit,
        )
        .await?;

    let org_event = AuditEvent {
        org_id: Some(org_id),
        actor: Actor::system(),
        request_id: None,
        action: kind.audit_action().to_owned(),
        object_type: Some("organization".to_owned()),
        object_id: Some(org_id),
        outcome: Outcome::Succeeded,
        metadata: serde_json::json!({
            "organizationId": org_id.to_string(),
            "ownerUserId": prepared.user_id.to_string(),
        }),
    };
    achilles_audit::record(&mut *tx, &org_event).await?;

    let invite_event = AuditEvent {
        org_id: Some(org_id),
        actor: Actor::system(),
        request_id: None,
        action: "member.invited".to_owned(),
        object_type: Some("user".to_owned()),
        object_id: Some(prepared.user_id),
        outcome: Outcome::Succeeded,
        metadata: serde_json::json!({
            "userId": prepared.user_id.to_string(),
            "role": OrgRole::Owner.as_str(),
        }),
    };
    achilles_audit::record(&mut *tx, &invite_event).await?;

    Ok(prepared)
}

fn validate_org_name(org_name: &str) -> Result<&str, BootstrapError> {
    let org_name = org_name.trim();
    let len = org_name.chars().count();
    if len == 0 || len > 200 {
        return Err(BootstrapError::InvalidInput(
            "organization name must be 1 to 200 characters",
        ));
    }
    if org_name.chars().any(char::is_control) {
        return Err(BootstrapError::InvalidInput(
            "organization name must not contain control characters",
        ));
    }
    Ok(org_name)
}

fn validate_inputs<'a>(
    org_name: &'a str,
    owner_email: &'a str,
) -> Result<(&'a str, &'a str, String), BootstrapError> {
    let org_name = validate_org_name(org_name)?;

    let trimmed_email = owner_email.trim();
    let normalized = email::normalize(trimmed_email);
    if !email::is_valid(&normalized) {
        return Err(BootstrapError::InvalidInput(
            "owner email must be a valid email address",
        ));
    }

    let local = normalized.split_once('@').map_or("", |(local, _)| local);
    let display_name: String = local.chars().take(200).collect();
    if display_name.is_empty() {
        return Err(BootstrapError::InvalidInput(
            "owner email must be a valid email address",
        ));
    }

    Ok((org_name, trimmed_email, display_name))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn validates_org_name_and_owner_email_and_derives_display_name() {
        let (org, email, display) =
            validate_inputs("  Acme Corp  ", "  Founder@Acme.test ").unwrap();
        assert_eq!(org, "Acme Corp");
        assert_eq!(email, "Founder@Acme.test");
        assert_eq!(display, "founder");

        let long_local = "a".repeat(220);
        let long_email = format!("{long_local}@b.co");
        let (_, _, display) = validate_inputs("Acme", &long_email).unwrap();
        assert_eq!(display.chars().count(), 200);

        for bad_org in ["", "   ", &"x".repeat(201), "Bad\x07Name", "Bad\nName"] {
            assert!(
                matches!(
                    validate_inputs(bad_org, "ok@acme.test"),
                    Err(BootstrapError::InvalidInput(_))
                ),
                "{bad_org:?}"
            );
        }

        for bad_email in [
            "not-an-email",
            "a b@acme.test",
            "a\0b@acme.test",
            "@acme.test",
        ] {
            assert!(
                matches!(
                    validate_inputs("Acme", bad_email),
                    Err(BootstrapError::InvalidInput(_))
                ),
                "{bad_email:?}"
            );
        }
    }

    #[test]
    fn bootstrap_output_debug_redacts_invite_link() {
        let out = BootstrapOutput {
            organization_id: Uuid::now_v7(),
            owner_user_id: Uuid::now_v7(),
            invite_link: "http://web.test/invite/secret-token".to_owned(),
        };
        let shown = format!("{out:?}");
        assert!(!shown.contains("secret-token"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }

    #[test]
    fn org_creation_audit_actions_match_spec() {
        assert_eq!(
            OrgCreation::Bootstrap.audit_action(),
            "organization.bootstrapped"
        );
        assert_eq!(OrgCreation::Seed.audit_action(), "organization.seeded");
    }
}
