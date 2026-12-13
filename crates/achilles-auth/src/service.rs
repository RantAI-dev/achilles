//! The auth service: login, sessions, invites and password resets against PostgreSQL.
//!
//! Every time comparison runs in SQL against `now()`, so clock skew between processes cannot
//! extend a session. Only `sha256(token)` ever reaches the database.

use std::sync::Arc;
use std::time::Instant;

use uuid::Uuid;

use achilles_core::error::FieldError;
use achilles_core::mail::{MailKind, MailMessage, MailTransport};

use crate::email;
use crate::error::AuthError;
use crate::model::{
    AuthSettings, ClientInfo, InviteIssued, Me, MeOrganization, MeUser, NewInvite, NewSession,
    OrgRole, PreparedInvite, PreparedPasswordReset, SessionContext,
};
use crate::password;
use crate::rate_limit::{Attempt, EmailKey, LoginLimiter};
use crate::token;

/// Invite links stay valid for seven days.
pub(crate) const INVITE_TTL_SECONDS: i64 = 7 * 24 * 3600;

/// Reset links stay valid for one hour.
const RESET_TTL_SECONDS: i64 = 3600;

/// `last_seen_at` updates at most once per minute per session.
const LAST_SEEN_THROTTLE_SECONDS: i64 = 60;

/// Invite and password identity, membership, sessions and one-time tokens.
///
/// The server wraps one `AuthService` in an `Arc`; the rate limiter and dummy hash live inside it,
/// one per process.
pub struct AuthService {
    pool: sqlx::PgPool,
    mail: Arc<dyn MailTransport>,
    pub(crate) settings: AuthSettings,
    pub(crate) limiter: LoginLimiter,
    // None only if argon2 failed at construction (practically impossible); login then skips the
    // dummy verify and says so in the log.
    dummy_hash: Option<String>,
}

impl std::fmt::Debug for AuthService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthService")
            .field("settings", &self.settings)
            .finish_non_exhaustive()
    }
}

impl AuthService {
    /// Builds a service over `pool`. Computes the dummy argon2id hash here, once per process: it
    /// costs a few tens of milliseconds at startup and keeps unknown users indistinguishable from
    /// wrong passwords during login.
    #[must_use]
    pub fn new(pool: sqlx::PgPool, mail: Arc<dyn MailTransport>, settings: AuthSettings) -> Self {
        let dummy_hash = password::dummy_hash();
        if dummy_hash.is_none() {
            tracing::warn!(
                "the dummy password hash failed to build; login timing may differ for unknown users"
            );
        }
        Self {
            pool,
            mail,
            settings,
            limiter: LoginLimiter::new(),
            dummy_hash,
        }
    }

    /// Signs a user in with email and password, creating one session.
    ///
    /// Unknown email, wrong password, an account that is not active, and a user without a
    /// membership all return the same `Unauthenticated` and count as one failure for the caller's
    /// IP and for the email.
    pub async fn login(
        &self,
        email: &str,
        password: &str,
        client: &ClientInfo,
    ) -> Result<NewSession, AuthError> {
        let normalized = email::normalize(email);
        // The limiter keys the email by digest, so a request body cannot choose a bucket's size.
        let email_key = EmailKey::of(&normalized);
        let now = Instant::now();
        // One atomic step: a blocked key refuses the attempt before any work, an allowed attempt is
        // counted for both keys at once, so concurrent sign-ins cannot slip past the limit between
        // a check and its count.
        let attempt = self
            .limiter
            .attempt_login(client.ip, &email_key, now)
            .map_err(|retry_after_seconds| AuthError::RateLimited {
                retry_after_seconds,
            })?;

        // An address no user can own is unknown without a database query: a control character
        // (for example a NUL byte) can never match a stored address and PostgreSQL rejects it in
        // text, and invites cap addresses at email::MAX_BYTES.
        let unknown =
            normalized.chars().any(char::is_control) || normalized.len() > email::MAX_BYTES;
        // One statement, one snapshot: the user and their oldest active membership arrive
        // together. A row without an organization is an account that cannot sign in yet.
        let identity = if unknown {
            None
        } else {
            self.find_login_identity(&normalized).await?
        };

        // A password longer than 1024 bytes is rejected as wrong without hashing, so the body
        // length cannot make argon2 do useless work.
        let verified = if password.len() > password::MAX_LOGIN_PASSWORD_BYTES {
            false
        } else {
            match &identity {
                Some(LoginIdentity {
                    password_hash: Some(hash),
                    status,
                    ..
                }) if status == "active" => {
                    password::verify(password.to_owned(), hash.clone()).await
                }
                _ => {
                    self.burn_dummy_password(password).await;
                    false
                }
            }
        };

        if !verified {
            return Err(AuthError::Unauthenticated);
        }

        let Some(identity) = identity else {
            // Verified implies a user, but the borrow checker cannot see it.
            return Err(AuthError::Unauthenticated);
        };
        let Some(org_id) = identity.org_id else {
            return Err(AuthError::Unauthenticated);
        };
        let user_id = identity.user_id;

        // The right password clears the email's failures and gives back its one IP attempt; the IP
        // keeps the failures of other attempts. Before the writes, so a lock timeout below is not
        // counted as a wrong password.
        self.limiter.login_succeeded(client.ip, &email_key, attempt);

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let token = self
            .create_session(user_id, org_id, client, &mut *tx)
            .await?;
        let me = self.load_me(user_id, org_id, &mut *tx).await?;
        tx.commit().await?;
        Ok(NewSession { token, me })
    }

    /// Resolves a raw session token to its session, user and organization.
    ///
    /// Returns `Unauthenticated` for a malformed token and for unknown, revoked, expired, idle or
    /// orphaned sessions, exactly as for an absent one.
    pub async fn authenticate(&self, token: &str) -> Result<SessionContext, AuthError> {
        // A cookie value that is not 43 base64url characters counts as no session.
        if token::decode(token).is_none() {
            return Err(AuthError::Unauthenticated);
        }
        let row = sqlx::query_as::<_, (Uuid, Uuid, Uuid, String)>(
            "SELECT s.id, s.user_id, s.org_id, om.role \
             FROM sessions s \
             JOIN users u ON u.id = s.user_id AND u.status = 'active' \
             JOIN org_members om ON om.user_id = s.user_id AND om.org_id = s.org_id \
               AND om.deactivated_at IS NULL \
             WHERE s.token_hash = $1 \
               AND s.revoked_at IS NULL \
               AND s.expires_at > now() \
               AND s.last_seen_at > now() - ($2 * interval '1 second')",
        )
        .bind(token::stored_hash(token).to_vec())
        .bind(self.settings.session_idle_timeout.as_secs() as i64)
        .fetch_optional(&self.pool)
        .await?;
        let Some((session_id, user_id, org_id, role)) = row else {
            return Err(AuthError::Unauthenticated);
        };
        let Ok(org_role) = role.parse::<OrgRole>() else {
            return Err(AuthError::Unauthenticated);
        };

        // Refresh the idle clock, but not on every request: a busy session would otherwise write
        // once per request for no gain. The throttle inside the subquery makes a locked session
        // row skip this refresh instead of failing the request.
        sqlx::query(
            "UPDATE sessions SET last_seen_at = now(), updated_at = now() \
             WHERE id = ( \
                 SELECT id FROM sessions \
                 WHERE id = $1 AND org_id = $2 \
                   AND now() - last_seen_at > ($3 * interval '1 second') \
                 FOR NO KEY UPDATE SKIP LOCKED \
             )",
        )
        .bind(session_id)
        .bind(org_id)
        .bind(LAST_SEEN_THROTTLE_SECONDS)
        .execute(&self.pool)
        .await?;

        Ok(SessionContext {
            session_id,
            user_id,
            org_id,
            org_role,
        })
    }

    /// The signed-in person and their organization for an authenticated session.
    pub async fn me(&self, session: &SessionContext) -> Result<Me, AuthError> {
        let me = self
            .load_me(session.user_id, session.org_id, &self.pool)
            .await?;
        Ok(me)
    }

    /// Revokes the session behind `token` and returns its id, so the caller can close that
    /// session's sockets. Unknown, malformed or already revoked tokens still succeed with `None`,
    /// so signing out is idempotent.
    pub async fn logout(&self, token: &str) -> Result<Option<Uuid>, AuthError> {
        if token::decode(token).is_none() {
            return Ok(None);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let revoked = sqlx::query_scalar::<_, Uuid>(
            "UPDATE sessions SET revoked_at = now(), updated_at = now() \
             WHERE token_hash = $1 AND revoked_at IS NULL \
             RETURNING id",
        )
        .bind(token::stored_hash(token).to_vec())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(revoked)
    }

    /// Resolves a session by id with the same predicates as [`Self::authenticate`], without
    /// refreshing its idle clock: a long-lived socket re-checks its session with this, and socket
    /// traffic must never keep a session alive.
    pub async fn session_by_id(&self, session_id: Uuid) -> Result<SessionContext, AuthError> {
        let row = sqlx::query_as::<_, (Uuid, Uuid, Uuid, String)>(
            "SELECT s.id, s.user_id, s.org_id, om.role \
             FROM sessions s \
             JOIN users u ON u.id = s.user_id AND u.status = 'active' \
             JOIN org_members om ON om.user_id = s.user_id AND om.org_id = s.org_id \
               AND om.deactivated_at IS NULL \
             WHERE s.id = $1 \
               AND s.revoked_at IS NULL \
               AND s.expires_at > now() \
               AND s.last_seen_at > now() - ($2 * interval '1 second')",
        )
        .bind(session_id)
        .bind(self.settings.session_idle_timeout.as_secs() as i64)
        .fetch_optional(&self.pool)
        .await?;
        let Some((session_id, user_id, org_id, role)) = row else {
            return Err(AuthError::Unauthenticated);
        };
        let Ok(org_role) = role.parse::<OrgRole>() else {
            return Err(AuthError::Unauthenticated);
        };
        Ok(SessionContext {
            session_id,
            user_id,
            org_id,
            org_role,
        })
    }

    /// Invites a person to `org_id`: creates the invited user, their primary email, the membership
    /// and the invite token in one transaction, then hands the link to the mail transport.
    pub async fn issue_invite(&self, invite: NewInvite) -> Result<InviteIssued, AuthError> {
        validate_invite(&invite)?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let prepared = self.prepare_invite(&mut tx, invite).await?;
        let user_id = prepared.user_id;
        tx.commit().await?;
        self.deliver_invite(prepared).await?;
        Ok(InviteIssued { user_id })
    }

    /// Writes the invited user, primary email, org membership and invite token inside `tx` without
    /// delivering mail. Call [`AuthService::deliver_invite`] only after `tx` commits.
    pub async fn prepare_invite(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        invite: NewInvite,
    ) -> Result<PreparedInvite, AuthError> {
        self.prepare_invite_with_id(tx, Uuid::now_v7(), invite)
            .await
    }

    /// Writes the invited user with a caller-supplied `user_id`, primary email, org membership and
    /// invite token inside `tx` without delivering mail.
    ///
    /// seed-dev only; HTTP handlers never call this.
    pub async fn prepare_invite_with_id(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        user_id: Uuid,
        invite: NewInvite,
    ) -> Result<PreparedInvite, AuthError> {
        let (display_name, given_email, normalized) = validate_invite(&invite)?;

        let invite_token = token::generate();

        let taken = sqlx::query("SELECT 1 FROM user_emails WHERE email_normalized = $1")
            .bind(&normalized)
            .fetch_optional(&mut **tx)
            .await?
            .is_some();
        if taken {
            return Err(AuthError::EmailTaken);
        }

        sqlx::query("INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, $2, NULL, 'invited')")
            .bind(user_id)
            .bind(display_name)
            .execute(&mut **tx)
            .await?;
        sqlx::query(
            "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
             VALUES ($1, $2, $3, $4, TRUE)",
        )
        .bind(Uuid::now_v7())
        .bind(user_id)
        .bind(given_email)
        .bind(&normalized)
        .execute(&mut **tx)
        .await
        .map_err(email_taken_if_unique_violation)?;
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(invite.org_id)
            .bind(user_id)
            .bind(invite.role.as_str())
            .execute(&mut **tx)
            .await?;
        sqlx::query(
            "INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, created_by) \
             VALUES ($1, $2, 'invite', $3, now() + ($4 * interval '1 second'), $5)",
        )
        .bind(Uuid::now_v7())
        .bind(user_id)
        .bind(token::stored_hash(&invite_token).to_vec())
        .bind(INVITE_TTL_SECONDS)
        .bind(invite.invited_by)
        .execute(&mut **tx)
        .await?;

        let link = format!("{}/invite/{}", self.settings.web_origin, invite_token);
        Ok(PreparedInvite {
            user_id,
            email: given_email.to_owned(),
            link,
        })
    }

    /// Hands a prepared invite to the configured mail transport. Call only after the transaction
    /// that created it has committed.
    pub async fn deliver_invite(&self, prepared: PreparedInvite) -> Result<(), AuthError> {
        self.send_mail(MailKind::Invite, &prepared.email, prepared.link)
            .await
    }

    /// Accepts an invite: checks the IP limiter, then the password policy, then consumes the token,
    /// activates the user and opens a session — all in one transaction, so a token works once even
    /// under two concurrent requests.
    pub async fn accept_invite(
        &self,
        invite_token: &str,
        password: &str,
        display_name: Option<&str>,
        client: &ClientInfo,
    ) -> Result<NewSession, AuthError> {
        let now = Instant::now();
        let attempt = self.attempt_token_use(client, now)?;
        let policy_errors = password::policy_errors(password);
        if !policy_errors.is_empty() {
            return Err(AuthError::InvalidInput(policy_errors));
        }
        let display_name = display_name.map(validated_name).transpose()?;
        // A malformed token is refused before argon2 spends its time on the password.
        if token::decode(invite_token).is_none() {
            return Err(self.invalid_token());
        }
        // Hash outside the transaction so the token row stays locked for the shortest time.
        let password_hash = password::hash(password.to_owned())
            .await
            .map_err(internal_failure)?;
        let token_hash = token::stored_hash(invite_token);

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = sqlx::query_as::<_, (Uuid,)>(
            "SELECT user_id FROM auth_tokens \
             WHERE kind = 'invite' AND token_hash = $1 \
               AND consumed_at IS NULL AND expires_at > now() \
             FOR UPDATE",
        )
        .bind(token_hash.as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let Some((user_id,)) = row else {
            return Err(self.invalid_token());
        };

        let activated = sqlx::query(
            "UPDATE users SET password_hash = $1, status = 'active', display_name = COALESCE($2, display_name), updated_at = now() \
             WHERE id = $3 AND status = 'invited'",
        )
        .bind(&password_hash)
        .bind(display_name)
        .bind(user_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if activated == 0 {
            return Err(self.invalid_token());
        }
        let Some((org_id, _role)) = self.oldest_membership(user_id, &mut *tx).await? else {
            return Err(self.invalid_token());
        };

        let consumed = sqlx::query(
            "UPDATE auth_tokens SET consumed_at = now(), updated_at = now() \
             WHERE token_hash = $1 AND kind = 'invite' AND consumed_at IS NULL",
        )
        .bind(token_hash.as_slice())
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if consumed != 1 {
            return Err(self.invalid_token());
        }

        let session_token = self
            .create_session(user_id, org_id, client, &mut *tx)
            .await?;
        tx.commit().await?;

        let me = self.load_me(user_id, org_id, &self.pool).await?;
        // The acceptance succeeded, so its one IP attempt is given back.
        self.limiter.token_use_succeeded(client.ip, attempt);
        Ok(NewSession {
            token: session_token,
            me,
        })
    }

    /// Sends a password reset link to the user's primary email. Marks any previous unconsumed
    /// reset token used first, so only the newest link works. Missing or inactive users are
    /// `NotFound`, without saying which.
    pub async fn issue_password_reset(
        &self,
        user_id: Uuid,
        issued_by: Option<Uuid>,
    ) -> Result<(), AuthError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let prepared = self
            .prepare_password_reset(&mut tx, user_id, issued_by)
            .await?;
        tx.commit().await?;
        self.deliver_password_reset(prepared).await
    }

    /// Cancels earlier reset tokens and inserts a fresh one inside `tx` without delivering mail.
    /// Call [`AuthService::deliver_password_reset`] only after `tx` commits.
    pub async fn prepare_password_reset(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        user_id: Uuid,
        issued_by: Option<Uuid>,
    ) -> Result<PreparedPasswordReset, AuthError> {
        let recipient = sqlx::query_as::<_, (String,)>(
            "SELECT e.email FROM users u \
             JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
             WHERE u.id = $1 AND u.status = 'active'",
        )
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((recipient,)) = recipient else {
            return Err(AuthError::NotFound);
        };

        let reset_token = token::generate();
        sqlx::query(
            "UPDATE auth_tokens SET consumed_at = now(), updated_at = now() \
             WHERE user_id = $1 AND kind = 'password_reset' AND consumed_at IS NULL",
        )
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, created_by) \
             VALUES ($1, $2, 'password_reset', $3, now() + ($4 * interval '1 second'), $5)",
        )
        .bind(Uuid::now_v7())
        .bind(user_id)
        .bind(token::stored_hash(&reset_token).to_vec())
        .bind(RESET_TTL_SECONDS)
        .bind(issued_by)
        .execute(&mut **tx)
        .await?;

        let link = format!(
            "{}/reset-password/{}",
            self.settings.web_origin, reset_token
        );
        Ok(PreparedPasswordReset {
            user_id,
            email: recipient,
            link,
        })
    }

    /// Hands a prepared password reset to the configured mail transport. Call only after the
    /// transaction that created it has committed.
    pub async fn deliver_password_reset(
        &self,
        prepared: PreparedPasswordReset,
    ) -> Result<(), AuthError> {
        self.send_mail(MailKind::PasswordReset, &prepared.email, prepared.link)
            .await
    }

    /// Revokes every live session `user_id` holds in `org_id` inside `tx`, returning the count
    /// revoked.
    pub async fn revoke_org_sessions(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        user_id: Uuid,
        org_id: Uuid,
    ) -> Result<u64, AuthError> {
        let result = sqlx::query(
            "UPDATE sessions SET revoked_at = now(), updated_at = now() \
             WHERE user_id = $1 AND org_id = $2 AND revoked_at IS NULL",
        )
        .bind(user_id)
        .bind(org_id)
        .execute(&mut **tx)
        .await?;
        Ok(result.rows_affected())
    }

    /// Confirms a password reset: consumes the token, sets the new hash and revokes every session
    /// the user still holds, in one transaction. Returns the user's id, so the caller can close
    /// that user's sockets.
    pub async fn confirm_password_reset(
        &self,
        reset_token: &str,
        password: &str,
        client: &ClientInfo,
    ) -> Result<Uuid, AuthError> {
        let now = Instant::now();
        let attempt = self.attempt_token_use(client, now)?;
        let policy_errors = password::policy_errors(password);
        if !policy_errors.is_empty() {
            return Err(AuthError::InvalidInput(policy_errors));
        }
        // A malformed token is refused before argon2 spends its time on the password.
        if token::decode(reset_token).is_none() {
            return Err(self.invalid_token());
        }
        let password_hash = password::hash(password.to_owned())
            .await
            .map_err(internal_failure)?;
        let token_hash = token::stored_hash(reset_token);

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = sqlx::query_as::<_, (Uuid,)>(
            "SELECT user_id FROM auth_tokens \
             WHERE kind = 'password_reset' AND token_hash = $1 \
               AND consumed_at IS NULL AND expires_at > now() \
             FOR UPDATE",
        )
        .bind(token_hash.as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let Some((user_id,)) = row else {
            return Err(self.invalid_token());
        };
        if self.oldest_membership(user_id, &mut *tx).await?.is_none() {
            return Err(self.invalid_token());
        }

        let updated = sqlx::query(
            "UPDATE users SET password_hash = $1, updated_at = now() \
             WHERE id = $2 AND status = 'active'",
        )
        .bind(&password_hash)
        .bind(user_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated == 0 {
            return Err(self.invalid_token());
        }
        let consumed = sqlx::query(
            "UPDATE auth_tokens SET consumed_at = now(), updated_at = now() \
             WHERE token_hash = $1 AND kind = 'password_reset' AND consumed_at IS NULL",
        )
        .bind(token_hash.as_slice())
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if consumed != 1 {
            return Err(self.invalid_token());
        }
        sqlx::query(
            "UPDATE sessions SET revoked_at = now(), updated_at = now() \
             WHERE user_id = $1 AND revoked_at IS NULL",
        )
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        // The confirmation succeeded, so its one IP attempt is given back.
        self.limiter.token_use_succeeded(client.ip, attempt);
        Ok(user_id)
    }

    /// One counted token-use attempt for the caller's IP: checked and counted under the limiter's
    /// one lock, before the password policy or any token work.
    fn attempt_token_use(&self, client: &ClientInfo, now: Instant) -> Result<Attempt, AuthError> {
        self.limiter
            .attempt_token_use(client.ip, now)
            .map_err(|retry_after_seconds| AuthError::RateLimited {
                retry_after_seconds,
            })
    }

    /// A bad, used or expired token: the attempt was already counted, so only the field error
    /// pointing at `/token` remains.
    fn invalid_token(&self) -> AuthError {
        AuthError::InvalidInput(vec![field_error(
            "/token",
            "invalid",
            "This link is not valid or has expired.",
        )])
    }

    async fn burn_dummy_password(&self, password: &str) {
        // Spends argon2's time when the user does not exist or cannot sign in, so a wrong password
        // and a missing user take as long as a real verify.
        if let Some(dummy_hash) = &self.dummy_hash {
            password::verify(password.to_owned(), dummy_hash.clone()).await;
        }
    }

    /// The login identity for one normalized address: the user, their password hash and status,
    /// and the organization of their oldest active membership, read in a single statement.
    /// `None` when no user owns the address; a row without an organization is an account that
    /// cannot sign in yet.
    async fn find_login_identity(
        &self,
        normalized: &str,
    ) -> Result<Option<LoginIdentity>, AuthError> {
        let row =
            sqlx::query_as::<_, (Uuid, Option<String>, String, Option<Uuid>, Option<String>)>(
                "SELECT u.id, u.password_hash, u.status, om.org_id, om.role \
             FROM users u \
             JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
             LEFT JOIN org_members om ON om.user_id = u.id AND om.deactivated_at IS NULL \
             WHERE e.email_normalized = $1 \
             ORDER BY om.created_at ASC, om.org_id ASC \
             LIMIT 1",
            )
            .bind(normalized)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(
            |(user_id, password_hash, status, org_id, role)| LoginIdentity {
                user_id,
                password_hash,
                status,
                org_id: match (org_id, role) {
                    (Some(org_id), Some(role)) if role.parse::<OrgRole>().is_ok() => Some(org_id),
                    _ => None,
                },
            },
        ))
    }

    /// The membership that wins when a user belongs to several organizations.
    async fn oldest_membership<'e, E>(
        &self,
        user_id: Uuid,
        executor: E,
    ) -> Result<Option<(Uuid, OrgRole)>, AuthError>
    where
        E: sqlx::Executor<'e, Database = sqlx::Postgres>,
    {
        let row = sqlx::query_as::<_, (Uuid, String)>(
            "SELECT om.org_id, om.role FROM org_members om \
             WHERE om.user_id = $1 AND om.deactivated_at IS NULL \
             ORDER BY om.created_at ASC, om.org_id ASC \
             LIMIT 1",
        )
        .bind(user_id)
        .fetch_optional(executor)
        .await?;
        Ok(row.and_then(|(org_id, role)| {
            role.parse::<OrgRole>()
                .ok()
                .map(|org_role| (org_id, org_role))
        }))
    }

    /// Inserts one session and returns its raw token.
    async fn create_session<'e, E>(
        &self,
        user_id: Uuid,
        org_id: Uuid,
        client: &ClientInfo,
        executor: E,
    ) -> Result<String, AuthError>
    where
        E: sqlx::Executor<'e, Database = sqlx::Postgres>,
    {
        let session_token = token::generate();
        sqlx::query(
            "INSERT INTO sessions (id, user_id, org_id, token_hash, expires_at, ip_address, user_agent) \
             VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 second'), $6, $7)",
        )
        .bind(Uuid::now_v7())
        .bind(user_id)
        .bind(org_id)
        .bind(token::stored_hash(&session_token))
        .bind(self.settings.session_ttl.as_secs() as i64)
        .bind(client.ip.to_string())
        .bind(client.user_agent.clone())
        .execute(executor)
        .await?;
        Ok(session_token)
    }

    /// The person and the organization behind an authenticated session. `Unauthenticated` when the
    /// membership is gone, which the server renders as a plain 401.
    async fn load_me<'e, E>(
        &self,
        user_id: Uuid,
        org_id: Uuid,
        executor: E,
    ) -> Result<Me, AuthError>
    where
        E: sqlx::Executor<'e, Database = sqlx::Postgres>,
    {
        let row = sqlx::query_as::<_, (String, String, Uuid, String, String)>(
            "SELECT e.email, u.display_name, o.id, o.name, om.role \
             FROM org_members om \
             JOIN users u ON u.id = om.user_id \
             JOIN organizations o ON o.id = om.org_id \
             JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
             WHERE om.user_id = $1 AND om.org_id = $2 AND om.deactivated_at IS NULL",
        )
        .bind(user_id)
        .bind(org_id)
        .fetch_optional(executor)
        .await?;
        let Some((email, display_name, org_id, org_name, role)) = row else {
            return Err(AuthError::Unauthenticated);
        };
        let Ok(org_role) = role.parse::<OrgRole>() else {
            return Err(AuthError::Unauthenticated);
        };
        Ok(Me {
            user: MeUser {
                id: user_id,
                email,
                display_name,
            },
            organization: MeOrganization {
                id: org_id,
                name: org_name,
                role: org_role,
            },
        })
    }

    async fn send_mail(&self, kind: MailKind, to: &str, link: String) -> Result<(), AuthError> {
        self.mail
            .send(MailMessage {
                kind,
                to: to.to_owned(),
                link,
            })
            .await
            .map_err(AuthError::Mail)
    }
}

/// What one login sign-in reads about its user in a single statement.
struct LoginIdentity {
    user_id: Uuid,
    password_hash: Option<String>,
    status: String,
    org_id: Option<Uuid>,
}

fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

/// `PasswordFailure` is an internal 500: it goes through `Database`, whose cause is logged and
/// whose client message is the registry's internal text.
fn internal_failure(failure: password::PasswordFailure) -> AuthError {
    AuthError::Database(sqlx::Error::Configuration(
        failure.message().to_owned().into(),
    ))
}

fn email_taken_if_unique_violation(err: sqlx::Error) -> AuthError {
    match &err {
        sqlx::Error::Database(db_err)
            if db_err.constraint() == Some("uq_user_emails_email_normalized") =>
        {
            AuthError::EmailTaken
        }
        _ => AuthError::Database(err),
    }
}

fn validate_invite(invite: &NewInvite) -> Result<(&str, &str, String), AuthError> {
    let mut errors = Vec::new();
    let display_name = match validated_name(&invite.display_name) {
        Ok(name) => Some(name),
        Err(AuthError::InvalidInput(mut errs)) => {
            errors.append(&mut errs);
            None
        }
        Err(err) => return Err(err),
    };
    let given_email = invite.email.trim();
    let normalized = email::normalize(given_email);
    if !email::is_valid(&normalized) {
        errors.push(field_error(
            "/email",
            "invalid",
            "Use a valid email address.",
        ));
    }
    if !errors.is_empty() {
        return Err(AuthError::InvalidInput(errors));
    }
    Ok((display_name.unwrap_or_default(), given_email, normalized))
}

fn validated_name(display_name: &str) -> Result<&str, AuthError> {
    match display_name.trim() {
        "" => Err(AuthError::InvalidInput(vec![field_error(
            "/displayName",
            "required",
            "Use 1 to 200 characters.",
        )])),
        name if name.chars().count() <= 200 => {
            // A control character would be stored in the user's name and shown in every UI;
            // PostgreSQL would reject a NUL outright.
            if name.chars().any(char::is_control) {
                return Err(AuthError::InvalidInput(vec![field_error(
                    "/displayName",
                    "invalid",
                    "Control characters are not allowed.",
                )]));
            }
            Ok(name)
        }
        _ => Err(AuthError::InvalidInput(vec![field_error(
            "/displayName",
            "invalid",
            "Use 1 to 200 characters.",
        )])),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::time::Duration;

    use crate::LogOnly;

    use super::*;

    /// A service whose pool points at a closed port: every path tested here must stay off it.
    fn service() -> AuthService {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(100))
            .connect_lazy("postgres://u:p@127.0.0.1:1/db")
            .unwrap();
        let settings = AuthSettings {
            web_origin: "http://web.test".to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        };
        AuthService::new(pool, Arc::new(LogOnly), settings)
    }

    fn invite(email: &str, display_name: &str) -> NewInvite {
        NewInvite {
            org_id: Uuid::now_v7(),
            email: email.to_owned(),
            display_name: display_name.to_owned(),
            role: OrgRole::Member,
            invited_by: None,
        }
    }

    fn invalid_fields(result: Result<InviteIssued, AuthError>) -> Vec<String> {
        match result {
            Err(AuthError::InvalidInput(errors)) => errors.into_iter().map(|e| e.field).collect(),
            other => panic!("expected invalid input, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn an_invite_email_with_a_control_character_or_inner_space_is_invalid_input() {
        let service = service();
        for email in [
            "a\0b@x.test",
            "a\nb@x.test",
            "a b@x.test",
            "a@x\u{2003}y.test",
        ] {
            let fields = invalid_fields(service.issue_invite(invite(email, "Ada")).await);
            assert_eq!(fields, vec!["/email".to_owned()], "{email:?}");
        }
    }

    #[tokio::test]
    async fn an_invite_display_name_with_a_control_character_is_invalid_input() {
        let service = service();
        for name in ["Ada\0L.", "Ada\nL.", "   ", &"a".repeat(201)] {
            let fields = invalid_fields(service.issue_invite(invite("a@x.test", name)).await);
            assert_eq!(fields, vec!["/displayName".to_owned()], "{name:?}");
        }
    }

    #[tokio::test]
    async fn an_invite_with_both_bad_name_and_bad_email_reports_both_fields() {
        let service = service();
        let fields = invalid_fields(service.issue_invite(invite("not-an-email", "   ")).await);
        assert_eq!(fields, vec!["/displayName".to_owned(), "/email".to_owned()]);
    }

    #[tokio::test]
    async fn a_malformed_token_is_refused_before_any_password_hash() {
        // Five malformed-token requests together must cost less than one argon2 hash; before the
        // token check moved up, each of them hashed the password first.
        let service = service();
        let client = ClientInfo {
            ip: "203.0.113.9".parse().unwrap(),
            user_agent: None,
        };
        let password = "a long enough password";
        let timer = Instant::now();
        password::hash(password.to_owned()).await.unwrap();
        let one_hash = timer.elapsed();

        let timer = Instant::now();
        for _ in 0..5 {
            let accepted = service.accept_invite("not-a-token", password, None, &client);
            assert!(matches!(accepted.await, Err(AuthError::InvalidInput(_))));
            let reset = service.confirm_password_reset("not-a-token", password, &client);
            assert!(matches!(reset.await, Err(AuthError::InvalidInput(_))));
        }
        let malformed = timer.elapsed();
        assert!(
            malformed < one_hash,
            "{malformed:?} vs one hash {one_hash:?}"
        );
    }
}
