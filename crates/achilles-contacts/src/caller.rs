//! Who is calling: the session's user, org and role, plus the request id for audit rows.

use achilles_audit::{Actor, ActorType, AuditContext, AuditEvent, Outcome};
use achilles_auth::{OrgRole, SessionContext};
use achilles_core::request_id::RequestId;
use achilles_perm::{OrgId, Subject, SubjectType};
use uuid::Uuid;

use crate::error::ContactsError;
use crate::members::{MembershipStatus, find as find_membership};

/// The authenticated caller of one request.
#[derive(Clone, Debug)]
pub struct Caller {
    pub user_id: Uuid,
    pub org_id: Uuid,
    pub role: OrgRole,
    pub request_id: Option<RequestId>,
}

impl Caller {
    #[must_use]
    pub fn from_session(session: &SessionContext, request_id: Option<RequestId>) -> Self {
        Self {
            user_id: session.user_id,
            org_id: session.org_id,
            role: session.org_role,
            request_id,
        }
    }

    #[must_use]
    pub fn is_guest(&self) -> bool {
        self.role == OrgRole::Guest
    }

    /// Owner or admin.
    #[must_use]
    pub fn is_org_admin(&self) -> bool {
        matches!(self.role, OrgRole::Owner | OrgRole::Admin)
    }

    /// `Err(PermissionDenied)` unless the caller is an owner or admin.
    pub fn require_org_admin(&self) -> Result<(), ContactsError> {
        if self.is_org_admin() {
            Ok(())
        } else {
            Err(ContactsError::PermissionDenied)
        }
    }

    /// `Err(PermissionDenied)` for a guest.
    pub fn require_not_guest(&self) -> Result<(), ContactsError> {
        if self.is_guest() {
            Err(ContactsError::PermissionDenied)
        } else {
            Ok(())
        }
    }

    /// The permission subject: `guest:U` for a guest, `user:U` otherwise.
    pub fn subject(&self) -> Result<Subject, ContactsError> {
        let kind = if self.is_guest() {
            SubjectType::Guest
        } else {
            SubjectType::User
        };
        Ok(Subject::new(kind, self.user_id)?)
    }

    pub fn org(&self) -> Result<OrgId, ContactsError> {
        Ok(OrgId::new(self.org_id)?)
    }

    /// The audit actor: `guest` or `user` with the caller's id.
    pub fn actor(&self) -> Result<Actor, ContactsError> {
        let kind = if self.is_guest() {
            ActorType::Guest
        } else {
            ActorType::User
        };
        Ok(Actor::new(kind, self.user_id)?)
    }

    /// The context `PgTupleWriter` records its grants and revokes under.
    pub fn audit_context(&self) -> Result<AuditContext, ContactsError> {
        Ok(AuditContext {
            actor: self.actor()?,
            request_id: self.request_id.clone(),
        })
    }

    /// Appends one succeeded audit row in the caller's org on `conn` (pass the write transaction).
    /// `metadata` must be a JSON object of ids, roles and field names: never an email, a token or a
    /// password.
    pub async fn audit(
        &self,
        conn: &mut sqlx::PgConnection,
        action: &str,
        object_type: &str,
        object_id: Uuid,
        metadata: serde_json::Value,
    ) -> Result<(), ContactsError> {
        let event = AuditEvent {
            org_id: Some(self.org_id),
            actor: self.actor()?,
            request_id: self.request_id.clone(),
            action: action.to_owned(),
            object_type: Some(object_type.to_owned()),
            object_id: Some(object_id),
            outcome: Outcome::Succeeded,
            metadata,
        };
        achilles_audit::record(conn, &event).await?;
        Ok(())
    }

    /// Re-verifies inside a write transaction that the caller's membership is still active with
    /// the same role. Public so other domain crates, such as `achilles-calendar`, run the same
    /// check inside their own write transactions.
    pub async fn recheck(&self, conn: &mut sqlx::PgConnection) -> Result<(), ContactsError> {
        let Some(current) = find_membership(&mut *conn, self.org_id, self.user_id).await? else {
            return Err(ContactsError::Unauthenticated);
        };
        if current.status != MembershipStatus::Active || current.role != self.role {
            return Err(ContactsError::Unauthenticated);
        }
        Ok(())
    }
}
