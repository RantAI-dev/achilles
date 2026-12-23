//! The Workspace half of a Doc created from a chat: the row, the chat's Editor grant and their
//! audit rows, in the caller's transaction. The server composes it with the card (docs/chat.md).

use achilles_core::asset_kind::AssetKind;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::create::create_asset_with_id;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::{AssetView, load_view};
use crate::assets::{NewAsset, valid_title};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateSource;

impl WorkspaceService {
    /// Creates an empty Doc under `asset_id` in the caller's My Drive and grants Editor to the
    /// chat. The caller has judged that they may create from `conversation_id`.
    pub async fn create_chat_doc(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        title: &str,
        conversation_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let new = NewAsset {
            kind: AssetKind::Doc,
            title: valid_title(title)?,
            space_id: None,
            ai_excluded: false,
            source: AssetCreateSource::New,
        };
        create_asset_with_id(conn, &ctx, asset_id, new).await?;
        self.grant_chat_editor(conn, &ctx, asset_id, conversation_id)
            .await
    }

    /// One asset as `caller` sees it, on their transaction: `NotFound` unless they may view it.
    pub async fn asset_view_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<AssetView, WorkspaceError> {
        if !self
            .check_asset_on(conn, caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        let row = fetch_asset_row(&mut *conn, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        load_view(conn, &ctx, &row).await
    }
}
