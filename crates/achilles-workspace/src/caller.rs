//! Who is calling: the session's user, org and role, plus the request id for audit rows.

use achilles_audit::{Actor, ActorType, AuditContext, AuditEvent, Outcome};
use achilles_auth::{OrgRole, SessionContext};
use achilles_core::request_id::RequestId;
use achilles_core::workspace_hooks::HookActor;
use achilles_perm::{OrgId, PermissionService, Subject, SubjectType};
use uuid::Uuid;

use crate::WorkspaceHooks;
use crate::error::WorkspaceError;

/// The authenticated caller of one workspace request.
#[derive(Clone, Debug)]
pub struct WorkspaceCaller {
    pub user_id: Uuid,
    pub org_id: Uuid,
    pub role: OrgRole,
    pub request_id: Option<RequestId>,
}

impl WorkspaceCaller {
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
    pub fn require_org_admin(&self) -> Result<(), WorkspaceError> {
        if self.is_org_admin() {
            Ok(())
        } else {
            Err(WorkspaceError::PermissionDenied)
        }
    }

    /// `Err(PermissionDenied)` for a guest.
    pub fn require_not_guest(&self) -> Result<(), WorkspaceError> {
        if self.is_guest() {
            Err(WorkspaceError::PermissionDenied)
        } else {
            Ok(())
        }
    }

    /// The permission subject: `guest:U` for a guest, `user:U` otherwise.
    pub fn subject(&self) -> Result<Subject, WorkspaceError> {
        let kind = if self.is_guest() {
            SubjectType::Guest
        } else {
            SubjectType::User
        };
        Ok(Subject::new(kind, self.user_id)?)
    }

    pub fn org(&self) -> Result<OrgId, WorkspaceError> {
        Ok(OrgId::new(self.org_id)?)
    }

    /// The audit actor: `guest` or `user` with the caller's id.
    pub fn actor(&self) -> Result<Actor, WorkspaceError> {
        let kind = if self.is_guest() {
            ActorType::Guest
        } else {
            ActorType::User
        };
        Ok(Actor::new(kind, self.user_id)?)
    }

    /// The context `PgTupleWriter` records its grants and revokes under.
    pub fn audit_context(&self) -> Result<AuditContext, WorkspaceError> {
        Ok(AuditContext {
            actor: self.actor()?,
            request_id: self.request_id.clone(),
        })
    }

    /// The actor workspace storage hooks run for.
    #[must_use]
    pub fn hook_actor(&self) -> HookActor {
        HookActor {
            user_id: Some(self.user_id),
            is_guest: self.is_guest(),
            request_id: self.request_id.clone(),
        }
    }

    /// Appends one succeeded audit row in the caller's org on `conn` (pass the write transaction).
    pub async fn audit(
        &self,
        conn: &mut sqlx::PgConnection,
        action: &str,
        object_type: &str,
        object_id: Uuid,
        metadata: serde_json::Value,
    ) -> Result<(), WorkspaceError> {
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
}

/// What a function running inside a caller's transaction needs beside the connection: who is
/// calling, who answers permission questions, and which storage hooks are registered.
pub struct WorkspaceContext<'a> {
    pub caller: &'a WorkspaceCaller,
    pub perm: &'a dyn PermissionService,
    pub hooks: &'a WorkspaceHooks,
}

impl<'a> WorkspaceContext<'a> {
    #[must_use]
    pub const fn new(
        caller: &'a WorkspaceCaller,
        perm: &'a dyn PermissionService,
        hooks: &'a WorkspaceHooks,
    ) -> Self {
        Self {
            caller,
            perm,
            hooks,
        }
    }
}
