//! Invite resend preparation in its own module so `service.rs` stays under the Rust line limit.

use std::time::Instant;

use uuid::Uuid;

use crate::error::AuthError;
use crate::model::PreparedInvite;
use crate::service::{AuthService, INVITE_TTL_SECONDS};
use crate::token;

impl AuthService {
    /// Cancels earlier unused invite tokens for `user_id` and writes a fresh invite token inside
    /// `tx` without delivering mail. Call [`AuthService::deliver_invite`] only after `tx` commits.
    pub async fn prepare_invite_resend(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        user_id: Uuid,
        issued_by: Option<Uuid>,
    ) -> Result<PreparedInvite, AuthError> {
        let now = Instant::now();
        self.limiter
            .attempt_invite_resend(user_id, now)
            .map_err(|retry_after_seconds| AuthError::RateLimited {
                retry_after_seconds,
            })?;

        // Lock invite tokens before reading the user row so concurrent accept_invite cannot invert lock order.
        sqlx::query(
            "UPDATE auth_tokens SET consumed_at = now(), updated_at = now() \
             WHERE user_id = $1 AND kind = 'invite' AND consumed_at IS NULL",
        )
        .bind(user_id)
        .execute(&mut **tx)
        .await?;

        let row = sqlx::query_as::<_, (String,)>(
            "SELECT e.email FROM users u \
             JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
             WHERE u.id = $1 AND u.status = 'invited'",
        )
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((email,)) = row else {
            return Err(AuthError::NotFound);
        };

        let invite_token = token::generate();
        sqlx::query(
            "INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, created_by) \
             VALUES ($1, $2, 'invite', $3, now() + ($4 * interval '1 second'), $5)",
        )
        .bind(Uuid::now_v7())
        .bind(user_id)
        .bind(token::stored_hash(&invite_token).to_vec())
        .bind(INVITE_TTL_SECONDS)
        .bind(issued_by)
        .execute(&mut **tx)
        .await?;

        let link = format!("{}/invite/{}", self.settings.web_origin, invite_token);
        Ok(PreparedInvite {
            user_id,
            email,
            link,
        })
    }
}
