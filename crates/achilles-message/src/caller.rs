//! Authenticated caller context for chat operations.

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_auth::{OrgRole, SessionContext};
use achilles_core::request_id::RequestId;
use achilles_perm::{OrgId, Subject, SubjectType};
use uuid::Uuid;

use crate::error::MessageError;

/// Authenticated principal invoking [`crate::MessageService`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caller {
    pub user_id: Uuid,
    pub org_id: Uuid,
    pub role: OrgRole,
    pub request_id: Option<RequestId>,
}

impl Caller {
    /// Builds a [`Caller`] from an authenticated [`SessionContext`].
    #[must_use]
    pub fn from_session(session: &SessionContext, request_id: Option<RequestId>) -> Self {
        Self {
            user_id: session.user_id,
            org_id: session.org_id,
            role: session.org_role,
            request_id,
        }
    }

    /// Returns `true` if the caller's role in their org is `guest`.
    #[must_use]
    pub fn is_guest(&self) -> bool {
        self.role == OrgRole::Guest
    }

    /// Returns `true` if the caller's org role is `owner` or `admin`. Org admins reach channels of
    /// their own org without being on the roster (docs/chat.md, "W2-10 additions" and "W2-11 additions").
    #[must_use]
    pub fn is_org_admin(&self) -> bool {
        matches!(self.role, OrgRole::Owner | OrgRole::Admin)
    }

    pub(crate) fn org(&self) -> Result<OrgId, MessageError> {
        OrgId::new(self.org_id).map_err(MessageError::from)
    }

    pub(crate) fn subject(&self) -> Result<Subject, MessageError> {
        let kind = subject_type_for_role(self.role);
        Subject::new(kind, self.user_id).map_err(MessageError::from)
    }

    pub(crate) fn actor(&self) -> Result<Actor, MessageError> {
        let kind = if self.is_guest() {
            ActorType::Guest
        } else {
            ActorType::User
        };
        Actor::new(kind, self.user_id).map_err(MessageError::from)
    }

    pub(crate) fn audit_context(&self) -> Result<AuditContext, MessageError> {
        Ok(AuditContext {
            actor: self.actor()?,
            request_id: self.request_id.clone(),
        })
    }
}

pub(crate) fn subject_type_for_role(role: OrgRole) -> SubjectType {
    if role == OrgRole::Guest {
        SubjectType::Guest
    } else {
        SubjectType::User
    }
}

pub(crate) fn subject_for(user_id: Uuid, role: OrgRole) -> Result<Subject, MessageError> {
    Subject::new(subject_type_for_role(role), user_id).map_err(MessageError::from)
}
