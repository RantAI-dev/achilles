//! Read endpoints (`get_call`, `list_active`) and [`PgActiveCallReader`] (docs/calendar-meetings.md "Calls").

use std::collections::HashMap;

use achilles_core::calls::{ActiveCallError, ActiveCallReader, ActiveCallSummary, BoxFuture};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::CallService;
use super::queries::{
    build_call_for_viewer, conversation_membership_from, fetch_call_row, fetch_participants,
    is_conversation_member,
};
use super::types::{Call, CallMediaKind, CallParticipantState, CallScope, CallState};
use crate::caller::Caller;
use crate::error::MeetingError;

impl CallService {
    /// `GET /v1/calls/{id}`.
    pub async fn get_call(&self, caller: &Caller, call_id: Uuid) -> Result<Call, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        let Some(call) = fetch_call_row(&self.pool, call_id).await? else {
            return Err(MeetingError::NotFound);
        };
        if !is_conversation_member(
            &self.pool,
            call.conversation_id,
            caller.org_id,
            caller.user_id,
        )
        .await?
        {
            return Err(MeetingError::NotFound);
        }
        let participants = fetch_participants(&self.pool, call.id, call.initiator_user_id).await?;
        Ok(build_call_for_viewer(
            &call,
            &participants,
            caller.org_id,
            caller.user_id,
        ))
    }

    /// `GET /v1/calls/active`: live calls on the caller's conversations, newest first.
    pub async fn list_active(&self, caller: &Caller) -> Result<Vec<Call>, MeetingError> {
        // Without a media plane no call can be live.
        if self.media.is_none() {
            return Ok(Vec::new());
        }

        let call_ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT cl.id \
             FROM calls cl \
             WHERE cl.state <> 'ended' \
               AND EXISTS (SELECT 1 {}) \
             ORDER BY cl.created_at DESC, cl.id DESC",
            conversation_membership_from("cl.conversation_id", Some("$1"), Some("$2"))
        )))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_all(&self.pool)
        .await?;

        let mut out = Vec::with_capacity(call_ids.len());
        for call_id in call_ids {
            if let Some(call) = fetch_call_row(&self.pool, call_id).await? {
                let participants =
                    fetch_participants(&self.pool, call.id, call.initiator_user_id).await?;
                out.push(build_call_for_viewer(
                    &call,
                    &participants,
                    caller.org_id,
                    caller.user_id,
                ));
            }
        }
        Ok(out)
    }
}

/// The real [`ActiveCallReader`], bound only with a media plane.
#[derive(Clone)]
pub struct PgActiveCallReader {
    pool: PgPool,
}

impl PgActiveCallReader {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl ActiveCallReader for PgActiveCallReader {
    fn active_calls<'a>(
        &'a self,
        org_id: Uuid,
        user_id: Uuid,
        conversation_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ActiveCallSummary>, ActiveCallError>> {
        Box::pin(async move {
            if conversation_ids.is_empty() {
                return Ok(HashMap::new());
            }

            let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT cl.id, cl.conversation_id, cl.meeting_id, cl.media_kind, cl.scope, \
                        cl.state, cl.is_ringing_group, cl.initiator_user_id, \
                        to_char(cl.ring_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ring_expires_at, \
                        (SELECT count(*) FROM call_participants cp WHERE cp.call_id = cl.id AND cp.state = 'joined')::bigint AS joined_count, \
                        me.state AS my_state, \
                        COALESCE(me.is_silent, false) AS row_is_silent \
                 FROM calls cl \
                 LEFT JOIN call_participants me \
                   ON me.call_id = cl.id AND me.org_id = $2 AND me.user_id = $3 \
                 WHERE cl.conversation_id = ANY($1) \
                   AND cl.state <> 'ended' \
                   AND EXISTS (SELECT 1 {})",
                conversation_membership_from("cl.conversation_id", Some("$2"), Some("$3"))
            )))
            .bind(conversation_ids)
            .bind(org_id)
            .bind(user_id)
            .fetch_all(&self.pool)
            .await
            .map_err(|err| ActiveCallError(err.to_string()))?;

            let mut out = HashMap::with_capacity(rows.len());
            for row in rows {
                let conv_id: Uuid = row
                    .try_get("conversation_id")
                    .map_err(|err| ActiveCallError(err.to_string()))?;
                let media_kind: String = row
                    .try_get("media_kind")
                    .map_err(|err| ActiveCallError(err.to_string()))?;
                let scope: String = row
                    .try_get("scope")
                    .map_err(|err| ActiveCallError(err.to_string()))?;
                let state: String = row
                    .try_get("state")
                    .map_err(|err| ActiveCallError(err.to_string()))?;
                if CallMediaKind::parse(&media_kind).is_none()
                    || CallScope::parse(&scope).is_none()
                    || CallState::parse(&state).is_none()
                {
                    return Err(ActiveCallError("invalid call enum in db".to_owned()));
                }
                let my_state: Option<String> = row
                    .try_get("my_state")
                    .map_err(|err| ActiveCallError(err.to_string()))?;
                let row_is_silent: bool = row
                    .try_get("row_is_silent")
                    .map_err(|err| ActiveCallError(err.to_string()))?;
                let is_silent = my_state.as_deref() == Some(CallParticipantState::Ringing.as_str())
                    && row_is_silent;

                out.insert(
                    conv_id,
                    ActiveCallSummary {
                        id: row
                            .try_get("id")
                            .map_err(|err| ActiveCallError(err.to_string()))?,
                        meeting_id: row
                            .try_get("meeting_id")
                            .map_err(|err| ActiveCallError(err.to_string()))?,
                        media_kind,
                        scope,
                        state,
                        is_ringing_group: row
                            .try_get("is_ringing_group")
                            .map_err(|err| ActiveCallError(err.to_string()))?,
                        initiator_id: row
                            .try_get("initiator_user_id")
                            .map_err(|err| ActiveCallError(err.to_string()))?,
                        ring_expires_at: row
                            .try_get("ring_expires_at")
                            .map_err(|err| ActiveCallError(err.to_string()))?,
                        joined_count: row
                            .try_get("joined_count")
                            .map_err(|err| ActiveCallError(err.to_string()))?,
                        my_state,
                        is_silent,
                    },
                );
            }
            Ok(out)
        })
    }
}
