//! Creating an asset row (never a content row) and its owner tuples, in the caller's
//! transaction.

use achilles_core::asset_kind::AssetKind;
use achilles_perm::{ObjectRef, ObjectType, PgTupleWriter, Relation};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::row::fetch_asset_row;
use crate::assets::view::{AccessContext, load_view_with_access};
use crate::assets::{AssetRow, CreateAssetInput, NewAsset, valid_title};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateRequest;
use crate::tuples::asset_owner_tuples;

/// Inserts one asset for `ctx.caller`: locks the destination Space `FOR SHARE` when set,
/// requires editor there (404 when the caller cannot view it, 403 when view only), refuses
/// a kind the hooks close, judges the title, calls the registered `AssetCreateGuard`,
/// writes the row, the owner tuples and the audit row.
pub async fn create_asset(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    new: NewAsset,
) -> Result<AssetRow, WorkspaceError> {
    create_asset_with_id(conn, ctx, Uuid::now_v7(), new).await
}

/// [`create_asset`] under an id the caller chose, for a create that claims its Idempotency-Key
/// with the asset id before the row exists.
pub async fn create_asset_with_id(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    asset_id: Uuid,
    new: NewAsset,
) -> Result<AssetRow, WorkspaceError> {
    let caller = ctx.caller;
    if let Some(space_id) = new.space_id {
        let locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(caller.org_id)
        .bind(space_id)
        .fetch_optional(&mut *conn)
        .await?;
        if locked.is_none() {
            return Err(WorkspaceError::NotFound);
        }
        let space = ObjectRef::new(ObjectType::new("space")?, space_id)?;
        // Asked on this transaction's connection: the caller already holds one pool
        // connection, and the permission service must not wait for a second one here.
        let viewer = Relation::new("viewer")?;
        if !ctx
            .perm
            .check_on(conn, caller.org()?, &caller.subject()?, &viewer, &space)
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        let editor = Relation::new("editor")?;
        if !ctx
            .perm
            .check_on(conn, caller.org()?, &caller.subject()?, &editor, &space)
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
    }

    // The last stop for every caller: after the Space answers, before the quota guard.
    if ctx.hooks.is_closed(new.kind) {
        return Err(WorkspaceError::KindClosed);
    }
    let title = valid_title(&new.title)?;

    let actor = caller.hook_actor();
    let request = AssetCreateRequest {
        org_id: caller.org_id,
        kind: new.kind,
        space_id: new.space_id,
        source: new.source.clone(),
        actor: &actor,
    };
    ctx.hooks
        .asset_create_guard()
        .check(conn, &request)
        .await?
        .map_err(WorkspaceError::CreateRefused)?;

    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id, ai_excluded) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(asset_id)
    .bind(caller.org_id)
    .bind(new.kind.as_str())
    .bind(&title)
    .bind(caller.user_id)
    .bind(new.space_id)
    .bind(new.ai_excluded)
    .execute(&mut *conn)
    .await?;
    let owner_subject = caller.subject()?;
    PgTupleWriter::write(
        conn,
        caller.org()?,
        &caller.audit_context()?,
        &asset_owner_tuples(caller.org_id, asset_id, &owner_subject, new.space_id),
    )
    .await?;
    caller
        .audit(
            conn,
            "workspace.asset_created",
            "asset",
            asset_id,
            json!({ "kind": new.kind.as_str(), "spaceId": new.space_id }),
        )
        .await?;
    fetch_asset_row(
        &mut *conn,
        caller.org_id,
        asset_id,
        crate::assets::row::AssetRowLock::None,
    )
    .await?
    .ok_or(WorkspaceError::NotFound)
}

impl WorkspaceService {
    /// Creates an empty asset of a CRDT or base kind for the caller, in their My Drive
    /// or in a Space they can edit.
    pub async fn create_asset(
        &self,
        caller: &WorkspaceCaller,
        input: CreateAssetInput,
    ) -> Result<crate::assets::AssetView, WorkspaceError> {
        if input.kind == AssetKind::File {
            return Err(WorkspaceError::field(
                "/kind",
                "invalid",
                "A file asset is created by upload, not here.",
            ));
        }
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        // Loaded before the transaction, for the same reason as in attach: the view's
        // permission listings must not ask the pool for a second connection while this
        // request holds one.
        let access = AccessContext::load_from_pool(&self.pool, &ctx).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The closed-kind refusal stands behind the Space answers inside `create_asset`
        // and ahead of the title and quota answers there; here it becomes the `/kind`
        // field answer a create carries, like the file answer above.
        let row = create_asset(
            &mut tx,
            &ctx,
            NewAsset {
                kind: input.kind,
                title: input.title,
                space_id: input.space_id,
                ai_excluded: false,
                source: crate::hooks::AssetCreateSource::New,
            },
        )
        .await
        .map_err(|err| match err {
            WorkspaceError::KindClosed => WorkspaceError::field(
                "/kind",
                "invalid",
                "Documents of this kind can no longer be created here.",
            ),
            other => other,
        })?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        tx.commit().await?;
        Ok(view)
    }
}
