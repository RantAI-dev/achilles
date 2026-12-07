//! Wire DTO for `ConversationResponse.activeCall`.

use achilles_core::calls::ActiveCallSummary;
use serde::Serialize;

/// Live call summary embedded on a conversation response for one viewer.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveCallSummaryResponse {
    pub id: String,
    pub meeting_id: String,
    pub media_kind: String,
    pub scope: String,
    pub state: String,
    pub is_ringing_group: bool,
    pub initiator_id: String,
    #[schema(required = true)]
    pub ring_expires_at: Option<String>,
    pub joined_count: i64,
    #[schema(required = true)]
    pub my_state: Option<String>,
    pub is_silent: bool,
}

impl From<ActiveCallSummary> for ActiveCallSummaryResponse {
    fn from(summary: ActiveCallSummary) -> Self {
        Self {
            id: summary.id.to_string(),
            meeting_id: summary.meeting_id.to_string(),
            media_kind: summary.media_kind,
            scope: summary.scope,
            state: summary.state,
            is_ringing_group: summary.is_ringing_group,
            initiator_id: summary.initiator_id.to_string(),
            ring_expires_at: summary.ring_expires_at,
            joined_count: summary.joined_count,
            my_state: summary.my_state,
            is_silent: summary.is_silent,
        }
    }
}
