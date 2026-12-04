//! Card types: the trait a card type implements, the context each call receives, and the registry
//! that maps a `cardType` to its handler (docs/chat.md, "W2-1 additions (PR3b)" and `chat.poll`).

mod limits;
mod poll;
mod registry;

use std::fmt;

use achilles_auth::{BoxFuture, OrgRole};
use achilles_core::error::FieldError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::types::CardView;

pub(crate) use limits::{MAX_CARD_PAYLOAD_BYTES, check_payload_size, check_view_limits};
pub(crate) use poll::PollCardHandler;
pub use registry::{CardRegistry, CardRegistryError};

/// Behaviour of one card type. Handlers are registered in a [`CardRegistry`].
pub trait CardHandler: Send + Sync + 'static {
    /// The `cardType` string. It must match `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`.
    fn card_type(&self) -> &'static str;

    /// Whether clients may create this card type through `POST /v1/conversations/{id}/cards`.
    fn is_client_creatable(&self) -> bool {
        false
    }

    /// Pure, runs before the transaction. Returns the normalized input (hashed for idempotency),
    /// the state and the view.
    fn create(&self, ctx: &CardCreateContext, input: &Value) -> Result<CardCreated, CardError>;

    /// Runs inside the action transaction after the message row lock and the caller's roster
    /// re-check. It may lock and write only its own tables. Any `Err` or [`CardOutcome::Unchanged`]
    /// rolls its writes back.
    fn act<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        ctx: &'a CardActionContext,
        state: &'a Value,
        action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>>;
}

/// Who creates a card, and where.
#[derive(Clone, Debug)]
pub struct CardCreateContext {
    pub conversation_id: Uuid,
    pub host_org_id: Option<Uuid>,
    pub author_org_id: Uuid,
    pub author_id: Uuid,
    pub author_role: OrgRole,
}

/// Who acts on a card, and where.
#[derive(Clone, Debug)]
pub struct CardActionContext {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub host_org_id: Option<Uuid>,
    pub author_org_id: Uuid,
    pub author_id: Uuid,
    pub actor_org_id: Uuid,
    pub actor_id: Uuid,
    pub actor_role: OrgRole,
    pub actor_role_in_host_org: Option<OrgRole>,
    pub actor_is_guest: bool,
}

/// The action a viewer sent: the action id and its optional value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardActionInput {
    pub action_id: String,
    pub value: Option<Value>,
}

/// Result of [`CardHandler::create`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardCreated {
    pub normalized_input: Value,
    pub state: Value,
    pub view: CardView,
}

/// A card's state and view after a change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardRender {
    pub state: Value,
    pub view: CardView,
}

/// Result of [`CardHandler::act`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CardOutcome {
    /// The action changed nothing. Nothing is written and no event follows.
    Unchanged,
    /// The action changed the card. `rev` rises by one and `message.updated` follows.
    Changed(CardRender),
}

/// Why a card handler refused. The service maps each variant to an HTTP status.
#[derive(Debug)]
pub enum CardError {
    /// Input is invalid. Each field error names a pointer under `/input` or `/value`.
    Invalid(Vec<FieldError>),
    /// The actor may not do this.
    Forbidden,
    /// The card is in a state that refuses this action, for example a closed poll.
    Conflict(&'static str),
    /// Internal failure. The text is for server logs only.
    Internal(String),
}

impl fmt::Display for CardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(_) => f.write_str("card input is invalid"),
            Self::Forbidden => f.write_str("card action forbidden"),
            Self::Conflict(message) => write!(f, "card conflict: {message}"),
            Self::Internal(cause) => write!(f, "card handler failed: {cause}"),
        }
    }
}
