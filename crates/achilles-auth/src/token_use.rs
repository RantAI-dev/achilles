//! One-time token consumption: invite acceptance and password reset confirmation.

use std::time::Instant;

use uuid::Uuid;

use crate::error::AuthError;
use crate::model::{ClientInfo, NewSession};
use crate::password;
use crate::rate_limit::Attempt;
use crate::service::{AuthService, field_error, internal_failure, validated_name};
use crate::token;

impl AuthService {
    /// Accepts an invite: checks the IP limiter, then the password policy, then consumes the token,
    /// activates the user, opens a session and loads the profile — all in one transaction, so a
    /// token works once even under two concurrent requests.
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

        match self
            .accept_invite_in_tx(&token_hash, &password_hash, display_name, client)
            .await
        {
            Ok(session) => {
                // The acceptance succeeded, so its one IP attempt is given back.
                self.limiter.token_use_succeeded(client.ip, attempt);
                Ok(session)
            }
            Err(err) => {
                if err.is_busy() {
                    self.limiter.token_use_succeeded(client.ip, attempt);
                }
                Err(err)
            }
        }
    }

    async fn accept_invite_in_tx(
        &self,
        token_hash: &[u8; 32],
        password_hash: &str,
        display_name: Option<&str>,
        client: &ClientInfo,
    ) -> Result<NewSession, AuthError> {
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
        .bind(password_hash)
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
        let me = self.load_me(user_id, org_id, &mut *tx).await?;
        tx.commit().await?;

        Ok(NewSession {
            token: session_token,
            me,
        })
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

        match self
            .confirm_password_reset_in_tx(&token_hash, &password_hash)
            .await
        {
            Ok(user_id) => {
                // The confirmation succeeded, so its one IP attempt is given back.
                self.limiter.token_use_succeeded(client.ip, attempt);
                Ok(user_id)
            }
            Err(err) => {
                if err.is_busy() {
                    self.limiter.token_use_succeeded(client.ip, attempt);
                }
                Err(err)
            }
        }
    }

    async fn confirm_password_reset_in_tx(
        &self,
        token_hash: &[u8; 32],
        password_hash: &str,
    ) -> Result<Uuid, AuthError> {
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
        .bind(password_hash)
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
}
