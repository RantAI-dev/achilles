//! The `calls.call` card a non-ringing group call posts: "Call in progress" with one
//! "Join call" action (docs/calendar-meetings.md "Calls"). Clients join with
//! `POST /v1/calls/{id}/accept`, so `act` changes nothing.

use achilles_auth::BoxFuture;
use achilles_core::error::FieldError;
use achilles_message::cards::{CardActionContext, CardActionInput, CardCreateContext};
use achilles_message::{
    CardAction, CardActionStyle, CardCreated, CardError, CardHandler, CardOutcome, CardView,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::CALL_CARD_TYPE;

/// Register it on the server's shared `CardRegistry` before the registry is handed to chat.
#[derive(Clone, Copy, Debug, Default)]
pub struct CallCardHandler;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallCardInput {
    pub call_id: Uuid,
    pub media_kind: String,
    pub initiator_name: String,
}

impl CardHandler for CallCardHandler {
    fn card_type(&self) -> &'static str {
        CALL_CARD_TYPE
    }

    fn create(&self, _ctx: &CardCreateContext, input: &Value) -> Result<CardCreated, CardError> {
        let parsed: CallCardInput = serde_json::from_value(input.clone()).map_err(|_| {
            CardError::Invalid(vec![FieldError {
                field: "/input".to_owned(),
                code: "invalid".to_owned(),
                message: "Invalid call card input.".to_owned(),
            }])
        })?;
        let text = match parsed.media_kind.as_str() {
            "audio" => format!("{} started an audio call.", parsed.initiator_name),
            "video" => format!("{} started a video call.", parsed.initiator_name),
            _ => {
                return Err(CardError::Invalid(vec![FieldError {
                    field: "/input/mediaKind".to_owned(),
                    code: "invalid".to_owned(),
                    message: "mediaKind must be audio or video.".to_owned(),
                }]));
            }
        };
        let call_id_str = parsed.call_id.hyphenated().to_string();
        let normalized_input = serde_json::to_value(&parsed)
            .map_err(|err| CardError::Internal(format!("serialize call card input: {err}")))?;
        let state = json!({
            "callId": call_id_str,
            "mediaKind": parsed.media_kind,
            "status": "live",
        });
        let view = CardView {
            card_type: CALL_CARD_TYPE.to_owned(),
            title: "Call in progress".to_owned(),
            text: Some(text),
            status: Some("live".to_owned()),
            fields: Vec::new(),
            actions: vec![CardAction {
                id: "join".to_owned(),
                label: "Join call".to_owned(),
                style: CardActionStyle::Primary,
                value: Some(json!({ "callId": call_id_str })),
                is_disabled: false,
                allowed_user_ids: None,
                selected_user_ids: Vec::new(),
            }],
        };
        Ok(CardCreated {
            normalized_input,
            state,
            view,
        })
    }

    fn act<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a Value,
        _action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async { Ok(CardOutcome::Unchanged) })
    }
}
