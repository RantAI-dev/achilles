//! Append-only audit log (docs/ARCHITECTURE.md §6.1). `record` is the only writer; the database
//! refuses UPDATE, DELETE and TRUNCATE on `audit_logs`.

use achilles_core::request_id::RequestId;
use uuid::Uuid;

/// Who performed an audited action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActorType {
    User,
    Guest,
    Bot,
    Agent,
    /// The server itself: bootstrap, migrations, scheduled jobs, directory sync.
    System,
}

impl ActorType {
    /// The value stored in `audit_logs.actor_type`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Guest => "guest",
            Self::Bot => "bot",
            Self::Agent => "agent",
            Self::System => "system",
        }
    }
}

/// A valid actor: `system` has no id, every other kind has a non-nil one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Actor {
    kind: ActorType,
    id: Option<Uuid>,
}

impl Actor {
    #[must_use]
    pub const fn system() -> Self {
        Self {
            kind: ActorType::System,
            id: None,
        }
    }

    /// Rejects `ActorType::System` (use [`Actor::system`]) and `Uuid::nil()`.
    pub fn new(kind: ActorType, id: Uuid) -> Result<Self, AuditError> {
        if kind == ActorType::System {
            return Err(AuditError::InvalidInput("a system actor has no id"));
        }
        if id.is_nil() {
            return Err(AuditError::InvalidInput("actor id is nil"));
        }
        Ok(Self { kind, id: Some(id) })
    }

    #[must_use]
    pub const fn kind(&self) -> ActorType {
        self.kind
    }

    #[must_use]
    pub const fn id(&self) -> Option<Uuid> {
        self.id
    }
}

/// Who is acting and under which request; passed to every writer that audits.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditContext {
    pub actor: Actor,
    pub request_id: Option<RequestId>,
}

/// How the audited action ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Succeeded,
    Denied,
    Blocked,
    Failed,
}

impl Outcome {
    /// The value stored in `audit_logs.outcome`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Denied => "denied",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
        }
    }
}

/// One row to append to `audit_logs`.
#[derive(Clone, Debug, PartialEq)]
pub struct AuditEvent {
    /// `None` only for events before an org is known, such as a failed login.
    pub org_id: Option<Uuid>,
    pub actor: Actor,
    pub request_id: Option<RequestId>,
    /// Lower `noun.verb_past` with dots, for example `permission.granted`.
    pub action: String,
    pub object_type: Option<String>,
    pub object_id: Option<Uuid>,
    pub outcome: Outcome,
    /// Must be a JSON object. Never a secret, a token or document content.
    pub metadata: serde_json::Value,
}

#[derive(Debug, thiserror::Error)]
pub enum AuditError {
    #[error("invalid audit event: {0}")]
    InvalidInput(&'static str),
    #[error("audit storage failed: {0}")]
    Storage(String),
}

/// Validates `event` and appends it on `conn`, returning the new row's id (UUID v7). Pass the
/// caller's transaction to commit the event together with the change it describes.
pub async fn record(conn: &mut sqlx::PgConnection, event: &AuditEvent) -> Result<Uuid, AuditError> {
    let _ = (conn, event);
    Err(AuditError::Storage(
        "record is not implemented yet".to_owned(),
    ))
}
