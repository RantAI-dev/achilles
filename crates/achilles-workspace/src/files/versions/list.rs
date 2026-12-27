//! One page of a file's versions, newest first, by a keyset cursor on the version number.

use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use uuid::Uuid;

use super::view::{FileVersion, load_versions_below};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, decode_payload, encode_payload};
use crate::spaces::parse_limit;

/// The most versions of one file that may be pinned.
pub const PIN_LIMIT: i64 = 200;

/// One page of versions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VersionPage {
    pub versions: Vec<FileVersion>,
    pub next_cursor: Option<String>,
    /// The pinned versions of the whole file, not only of this page.
    pub pinned_count: i64,
}

/// The pinned versions of the whole file.
pub(super) async fn pinned_count(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<i64, WorkspaceError> {
    let count = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_file_versions \
         WHERE org_id = $1 AND asset_id = $2 AND is_pinned",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_one(conn)
    .await?;
    Ok(count)
}

/// The number of the last version of a page, bound to its file.
#[derive(Serialize, Deserialize)]
struct VersionCursor {
    v: u32,
    asset: Uuid,
    number: i32,
}

/// The number the next page starts below. A cursor of another file is refused, so it cannot
/// silently skip versions of this one.
fn after(cursor: Option<&str>, asset_id: Uuid) -> Result<Option<i32>, WorkspaceError> {
    let Some(raw) = cursor else {
        return Ok(None);
    };
    match decode_payload::<VersionCursor>(raw) {
        Ok(cursor)
            if cursor.v == CURSOR_VERSION && cursor.asset == asset_id && cursor.number >= 1 =>
        {
            Ok(Some(cursor.number))
        }
        _ => Err(WorkspaceError::field(
            "/cursor",
            "invalid",
            "Cursor is invalid.",
        )),
    }
}

/// Both query values, judged before the file is looked up; a 400 names each bad one.
fn page_request(
    limit: Option<&str>,
    cursor: Option<&str>,
    asset_id: Uuid,
) -> Result<(i64, Option<i32>), WorkspaceError> {
    match (parse_limit(limit), after(cursor, asset_id)) {
        (Ok(limit), Ok(after)) => Ok((limit, after)),
        (Err(WorkspaceError::Invalid(mut fields)), Err(WorkspaceError::Invalid(more))) => {
            fields.extend(more);
            Err(WorkspaceError::Invalid(fields))
        }
        (Err(err), _) | (_, Err(err)) => Err(err),
    }
}

impl WorkspaceService {
    /// The versions of a file, for an editor.
    pub async fn list_file_versions(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<VersionPage, WorkspaceError> {
        let (limit, below) = page_request(limit, cursor, asset_id)?;
        let mut tx = self.editor_snapshot(caller, asset_id).await?;
        let pinned_count = pinned_count(&mut tx, caller.org_id, asset_id).await?;
        // One row more than the page tells whether another page follows.
        let mut versions = load_versions_below(
            &mut tx,
            caller.org_id,
            asset_id,
            below,
            limit.saturating_add(1),
        )
        .await?;
        tx.commit().await?;
        let size = usize::try_from(limit).unwrap_or(usize::MAX);
        let more = versions.len() > size;
        versions.truncate(size);
        let next_cursor = match versions.last() {
            Some(last) if more => Some(encode_payload(&VersionCursor {
                v: CURSOR_VERSION,
                asset: asset_id,
                number: last.version_number,
            })?),
            _ => None,
        };
        Ok(VersionPage {
            versions,
            next_cursor,
            pinned_count,
        })
    }
}
