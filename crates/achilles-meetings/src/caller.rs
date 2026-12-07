//! Authenticated caller context for meeting operations.

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_auth::{OrgRole, SessionContext};
use achilles_core::request_id::RequestId;
use achilles_perm::{OrgId, Subject, SubjectType};
use uuid::Uuid;

use crate::error::MeetingError;

/// Authenticated principal invoking [`crate::MeetingService`].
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

    pub(crate) fn org(&self) -> Result<OrgId, MeetingError> {
        OrgId::new(self.org_id).map_err(MeetingError::from)
    }

    pub(crate) fn subject(&self) -> Result<Subject, MeetingError> {
        let kind = subject_type_for_role(self.role);
        Subject::new(kind, self.user_id).map_err(MeetingError::from)
    }

    pub(crate) fn actor(&self) -> Result<Actor, MeetingError> {
        let kind = if self.is_guest() {
            ActorType::Guest
        } else {
            ActorType::User
        };
        Actor::new(kind, self.user_id).map_err(MeetingError::from)
    }

    pub(crate) fn audit_context(&self) -> Result<AuditContext, MeetingError> {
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

pub(crate) fn subject_for(user_id: Uuid, role: OrgRole) -> Result<Subject, MeetingError> {
    Subject::new(subject_type_for_role(role), user_id).map_err(MeetingError::from)
}
