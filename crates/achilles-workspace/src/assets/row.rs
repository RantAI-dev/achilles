//! Locking one live asset row: the single trash gate every mutation passes.

use achilles_core::asset_kind::AssetKind;
use achilles_perm::{ObjectRef, ObjectType, Relation, Subject, SubjectType};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// One `workspace_assets` row joined with the owner and Space display names, in
/// `AssetRow` order; timestamps are preformatted UTC strings.
type AssetRowTuple = (
    Uuid,
    Uuid,
    String,
    String,
    Uuid,
    String,
    Option<Uuid>,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
    bool,
);

fn asset_row_of(row: AssetRowTuple) -> AssetRow {
    // The CHECK constraint makes an unknown stored kind unreachable; fall back to Doc
    // rather than failing the read, as the Space reads fall back to their defaults.
    AssetRow {
        id: row.0,
        org_id: row.1,
        kind: AssetKind::parse(&row.2).unwrap_or(AssetKind::Doc),
        title: row.3,
        owner_id: row.4,
        owner_display_name: row.5,
        space_id: row.6,
        space_name: row.7,
        trashed_at: row.8,
        purge_at: row.9,
        created_at: row.10,
        updated_at: row.11,
        ai_excluded: row.12,
    }
}

/// The `workspace_assets` columns every asset read returns, in `AssetRowTuple` order; a
/// macro so the three reads below share one literal spelling.
macro_rules! asset_columns {
    () => {
        "a.id, a.org_id, a.kind, a.title, a.owner_id, u.display_name AS owner_display_name, \
         a.space_id, s.name AS space_name, \
         to_char(a.trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS trashed_at, \
         to_char(a.purge_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS purge_at, \
         to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
         to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
         a.ai_excluded AS ai_excluded"
    };
}

const ASSET_SELECT: &str = concat!(
    "SELECT ",
    asset_columns!(),
    " FROM workspace_assets a \
     JOIN users u ON u.id = a.owner_id \
     LEFT JOIN workspace_spaces s ON s.org_id = a.org_id AND s.id = a.space_id \
     WHERE a.org_id = $1 AND a.id = $2"
);

const ASSET_SELECT_FOR_UPDATE: &str = concat!(
    "SELECT ",
    asset_columns!(),
    " FROM workspace_assets a \
     JOIN users u ON u.id = a.owner_id \
     LEFT JOIN workspace_spaces s ON s.org_id = a.org_id AND s.id = a.space_id \
     WHERE a.org_id = $1 AND a.id = $2 FOR UPDATE OF a"
);

const ASSET_SELECT_FOR_SHARE: &str = concat!(
    "SELECT ",
    asset_columns!(),
    " FROM workspace_assets a \
     JOIN users u ON u.id = a.owner_id \
     LEFT JOIN workspace_spaces s ON s.org_id = a.org_id AND s.id = a.space_id \
     WHERE a.org_id = $1 AND a.id = $2 FOR SHARE OF a"
);

/// How a fetch locks the asset row (`OF a` keeps the joined rows unlocked).
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum AssetRowLock {
    None,
    Update,
    Share,
}

/// One asset row in one org, optionally locked until the caller's transaction ends.
pub(crate) async fn fetch_asset_row<'e, E>(
    executor: E,
    org_id: Uuid,
    asset_id: Uuid,
    lock: AssetRowLock,
) -> Result<Option<AssetRow>, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let sql = match lock {
        AssetRowLock::None => ASSET_SELECT,
        AssetRowLock::Update => ASSET_SELECT_FOR_UPDATE,
        AssetRowLock::Share => ASSET_SELECT_FOR_SHARE,
    };
    let row: Option<AssetRowTuple> = sqlx::query_as::<_, AssetRowTuple>(sql)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(executor)
        .await?;
    Ok(row.map(asset_row_of))
}

/// The permission subject of an asset's owner: `guest:U` when the owner's org role is
/// guest, `user:U` otherwise. The owner row always exists (the assets FK); a missing row
/// reads as a user rather than failing the write.
pub(crate) async fn owner_subject<'e, E>(
    executor: E,
    org_id: Uuid,
    owner_id: Uuid,
) -> Result<Subject, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let role: Option<String> =
        sqlx::query_scalar("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2")
            .bind(org_id)
            .bind(owner_id)
            .fetch_optional(executor)
            .await?;
    let kind = if role.as_deref() == Some("guest") {
        SubjectType::Guest
    } else {
        SubjectType::User
    };
    Ok(Subject::new(kind, owner_id)?)
}

/// Locks the organization `FOR KEY SHARE`. `NotFound` when it is gone. A duplicate, an attach and
/// a thumbnail write take it before any asset row: an organization delete locks the organization,
/// then cascades into the assets.
pub async fn lock_organization_shared(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<(), WorkspaceError> {
    if crate::storage::lock_organization_row(conn, org_id).await? {
        Ok(())
    } else {
        Err(WorkspaceError::NotFound)
    }
}

/// Locks the asset row `FOR UPDATE` and returns it: `NotFound` when absent,
/// `AssetTrashed` when `trashed_at` is set. Every asset mutation calls this first.
pub async fn lock_live_asset(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<AssetRow, WorkspaceError> {
    let row = fetch_asset_row(&mut *conn, org_id, asset_id, AssetRowLock::Update)
        .await?
        .ok_or(WorkspaceError::NotFound)?;
    if row.trashed_at.is_some() {
        return Err(WorkspaceError::AssetTrashed);
    }
    Ok(row)
}

/// The same with `FOR SHARE`, for readers that then write beside the row: duplicate
/// (on the source) and CRDT writes that need the asset row.
pub async fn lock_live_asset_shared(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<AssetRow, WorkspaceError> {
    let row = fetch_asset_row(&mut *conn, org_id, asset_id, AssetRowLock::Share)
        .await?
        .ok_or(WorkspaceError::NotFound)?;
    if row.trashed_at.is_some() {
        return Err(WorkspaceError::AssetTrashed);
    }
    Ok(row)
}

impl WorkspaceService {
    pub(crate) fn asset_object(&self, asset_id: Uuid) -> Result<ObjectRef, WorkspaceError> {
        Ok(ObjectRef::new(ObjectType::new("asset")?, asset_id)?)
    }

    /// The question both asset checks ask, built once so they can never differ in shape.
    fn asset_check(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        relation_name: &str,
    ) -> Result<
        (
            achilles_perm::OrgId,
            achilles_perm::Subject,
            Relation,
            ObjectRef,
        ),
        WorkspaceError,
    > {
        Ok((
            caller.org()?,
            caller.subject()?,
            Relation::new(relation_name)?,
            self.asset_object(asset_id)?,
        ))
    }

    /// Whether `caller` holds `relation_name` on one asset, through committed tuples.
    pub(crate) async fn check_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        relation_name: &str,
    ) -> Result<bool, WorkspaceError> {
        let (org, subject, relation, object) = self.asset_check(caller, asset_id, relation_name)?;
        Ok(self.perm.check(org, &subject, &relation, &object).await?)
    }

    /// Whether `caller` holds `relation_name` on one asset, asked on the caller's own
    /// transaction connection: choose this inside a transaction that already holds a pool
    /// connection, so the check never waits for a second one, and so it sees tuples as
    /// committed by the time this transaction holds its locks.
    pub(crate) async fn check_asset_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        relation_name: &str,
    ) -> Result<bool, WorkspaceError> {
        let (org, subject, relation, object) = self.asset_check(caller, asset_id, relation_name)?;
        Ok(self
            .perm
            .check_on(conn, org, &subject, &relation, &object)
            .await?)
    }

    /// The caller's live membership judged on `conn` inside their transaction: the
    /// caller refreshed with the current org role, and whether that membership is
    /// active. A plain read, never a lock on the membership row, so judging it
    /// after the asset lock cannot cycle against an admin transaction locking the
    /// membership first. A missing membership refreshes nothing and is not active.
    pub(crate) async fn live_caller_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
    ) -> Result<(WorkspaceCaller, bool), WorkspaceError> {
        let found =
            achilles_contacts::find_membership(&mut *conn, caller.org_id, caller.user_id).await?;
        Ok(match found {
            Some(membership) => (
                WorkspaceCaller {
                    role: membership.role,
                    ..caller.clone()
                },
                membership.status == achilles_contacts::MembershipStatus::Active,
            ),
            None => (caller.clone(), false),
        })
    }
}
