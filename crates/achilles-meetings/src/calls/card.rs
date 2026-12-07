//! The `calls.call` card a non-ringing group call posts (plan D16): "Call in progress" with one
//! "Join call" action. Clients join with `POST /v1/calls/{id}/accept`, so `act` changes nothing.

use achilles_auth::BoxFuture;
use achilles_message::cards::{CardActionContext, CardActionInput, CardCreateContext};
use achilles_message::{CardCreated, CardError, CardHandler, CardOutcome};
use serde_json::Value;
use sqlx::PgConnection;

use super::CALL_CARD_TYPE;

/// Register it on the server's shared `CardRegistry` before the registry is handed to chat.
#[derive(Clone, Copy, Debug, Default)]
pub struct CallCardHandler;

impl CardHandler for CallCardHandler {
    fn card_type(&self) -> &'static str {
        CALL_CARD_TYPE
    }

    fn create(&self, _ctx: &CardCreateContext, _input: &Value) -> Result<CardCreated, CardError> {
        Err(CardError::Internal(
            "call cards are not implemented yet".to_owned(),
        ))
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
