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
    /// The insert failed; `cause` is for logs only, and `retry` is the shared
    /// classification ([`achilles_db::retry_class`]) computed where the database
    /// error was known, so a caller retrying its whole transaction can tell a
    /// failover from a refusal of the row and from a wait already spent.
    #[error("audit storage failed: {cause}")]
    Storage {
        cause: String,
        retry: achilles_core::error::RetryClass,
    },
}

impl AuditError {
    /// A storage failure from a database error, classified by the shared retry rule.
    #[must_use]
    pub fn storage(err: &sqlx::Error) -> Self {
        Self::Storage {
            cause: err.to_string(),
            retry: achilles_db::retry_class(err),
        }
    }

    /// Whether a bounded fresh transaction may clear this failure.
    #[must_use]
    pub const fn is_retryable(&self) -> bool {
        match self {
            Self::Storage { retry, .. } => retry.is_retryable(),
            Self::InvalidInput(_) => false,
        }
    }

    /// How a fresh transaction may clear this failure.
    #[must_use]
    pub const fn retry_class(&self) -> achilles_core::error::RetryClass {
        match self {
            Self::Storage { retry, .. } => *retry,
            Self::InvalidInput(_) => achilles_core::error::RetryClass::Refused,
        }
    }
}

/// Validates `event` and appends it on `conn`, returning the new row's id (UUID v7). Pass the
/// caller's transaction to commit the event together with the change it describes.
pub async fn record(conn: &mut sqlx::PgConnection, event: &AuditEvent) -> Result<Uuid, AuditError> {
    validate(event)?;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO audit_logs \
         (id, org_id, actor_type, actor_id, request_id, action, object_type, object_id, \
          outcome, metadata, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now())",
    )
    .bind(id)
    .bind(event.org_id)
    .bind(event.actor.kind().as_str())
    .bind(event.actor.id())
    .bind(event.request_id.as_ref().map(RequestId::as_str))
    .bind(event.action.as_str())
    .bind(event.object_type.as_deref())
    .bind(event.object_id)
    .bind(event.outcome.as_str())
    .bind(&event.metadata)
    .execute(&mut *conn)
    .await
    .map_err(|err| AuditError::storage(&err))?;
    Ok(id)
}

/// The whole event is checked before the first statement, so an invalid event never writes.
fn validate(event: &AuditEvent) -> Result<(), AuditError> {
    if !is_action(&event.action) {
        return Err(AuditError::InvalidInput(
            "action must match ^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$",
        ));
    }
    if let Some(object_type) = &event.object_type
        && !is_object_type(object_type)
    {
        return Err(AuditError::InvalidInput(
            "object type must match ^[a-z][a-z0-9_]{0,62}$",
        ));
    }
    if event.object_id.is_some() && event.object_type.is_none() {
        return Err(AuditError::InvalidInput(
            "an object id needs an object type",
        ));
    }
    if event.org_id.is_some_and(|id| id.is_nil()) {
        return Err(AuditError::InvalidInput("org id is nil"));
    }
    if event.object_id.is_some_and(|id| id.is_nil()) {
        return Err(AuditError::InvalidInput("object id is nil"));
    }
    if !event.metadata.is_object() {
        return Err(AuditError::InvalidInput("metadata must be a JSON object"));
    }
    Ok(())
}

/// One dot-separated action component, `^[a-z][a-z0-9_]*$`.
fn is_action_component(component: &str) -> bool {
    let mut bytes = component.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`: at least two dot-separated components.
fn is_action(action: &str) -> bool {
    match action.split_once('.') {
        Some((first, rest)) => {
            is_action_component(first) && rest.split('.').all(is_action_component)
        }
        None => false,
    }
}

/// `^[a-z][a-z0-9_]{0,62}$`, the same pattern as the migration's CHECK. Written by hand because
/// there is no regex dependency; achilles-perm keeps its own copy for its own names.
fn is_object_type(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    name.len() <= 63
        && first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}
