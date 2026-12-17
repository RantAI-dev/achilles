//! The room manager's access check over `WorkspaceService::document_access`. A database
//! error is `AccessError::Unavailable`, never a refusal: the socket closes 1013 and the
//! caller may retry, instead of losing a member on a transient failure.

use achilles_auth::SessionContext;
use achilles_collab::transport::BoxFuture;
use achilles_collab::{AccessCheck, AccessError, DocRole, DocumentAccess};
use achilles_workspace::WorkspaceCaller;
use achilles_workspace::WorkspaceService;
use achilles_workspace::assets::grants::AssetRole;
use uuid::Uuid;

pub(crate) struct WorkspaceAccessCheck {
    workspace: WorkspaceService,
}

impl WorkspaceAccessCheck {
    pub(crate) fn new(workspace: WorkspaceService) -> Self {
        Self { workspace }
    }
}

const fn to_doc_role(role: AssetRole) -> DocRole {
    match role {
        AssetRole::Viewer => DocRole::Viewer,
        AssetRole::Commenter => DocRole::Commenter,
        AssetRole::Editor => DocRole::Editor,
    }
}

impl AccessCheck for WorkspaceAccessCheck {
    fn document<'a>(
        &'a self,
        session: &'a SessionContext,
        asset_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
        Box::pin(async move {
            let caller = WorkspaceCaller::from_session(session, None);
            match self.workspace.document_access(&caller, asset_id).await {
                Ok(Some(info)) => Ok(Some(DocumentAccess {
                    org_id: session.org_id,
                    kind: info.kind,
                    role: to_doc_role(info.role),
                    display_name: info.display_name,
                })),
                Ok(None) => Ok(None),
                Err(err) => {
                    tracing::warn!(error = %err, "document access check failed");
                    Err(AccessError::Unavailable)
                }
            }
        })
    }
}

#[cfg(test)]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn each_asset_role_maps_to_the_same_doc_role() {
        assert_eq!(to_doc_role(AssetRole::Viewer), DocRole::Viewer);
        assert_eq!(to_doc_role(AssetRole::Commenter), DocRole::Commenter);
        assert_eq!(to_doc_role(AssetRole::Editor), DocRole::Editor);
    }
}
