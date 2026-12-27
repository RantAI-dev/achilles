//! One version of a Drive file as the API shows it. Every route that answers with a version
//! reads it here.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// Who made a version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VersionAuthor {
    pub id: Uuid,
    pub display_name: String,
}

/// One version of a file, its times as the API writes them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileVersion {
    pub id: Uuid,
    pub version_number: i32,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub has_thumbnail: bool,
    pub is_pinned: bool,
    pub is_current: bool,
    pub restored_from_version: Option<i32>,
    /// `None` when the account is gone.
    pub created_by: Option<VersionAuthor>,
    pub created_at: String,
    /// `None` for the current version.
    pub superseded_at: Option<String>,
    /// When the age rule may delete it; `None` for the current one, a pinned one and one that
    /// was never superseded.
    pub kept_until: Option<String>,
}

#[derive(sqlx::FromRow)]
struct VersionRow {
    id: Uuid,
    version_number: i32,
    filename: String,
    content_type: String,
    size_bytes: i64,
    has_thumbnail: bool,
    is_pinned: bool,
    is_current: bool,
    restored_from_version: Option<i32>,
    author_id: Option<Uuid>,
    author_name: Option<String>,
    created_at: String,
    superseded_at: Option<String>,
    kept_until: Option<String>,
}

impl From<VersionRow> for FileVersion {
    fn from(row: VersionRow) -> Self {
        Self {
            id: row.id,
            version_number: row.version_number,
            filename: row.filename,
            content_type: row.content_type,
            size_bytes: row.size_bytes,
            has_thumbnail: row.has_thumbnail,
            is_pinned: row.is_pinned,
            is_current: row.is_current,
            restored_from_version: row.restored_from_version,
            created_by: row
                .author_id
                .zip(row.author_name)
                .map(|(id, display_name)| VersionAuthor { id, display_name }),
            created_at: row.created_at,
            superseded_at: row.superseded_at,
            kept_until: row.kept_until,
        }
    }
}

/// The `SELECT` of every [`FileVersion`] field for the versions of one file (`$1` org, `$2`
/// asset). The caller appends its own filter and order. The age rule counts in hours, so no
/// session time zone shifts it.
macro_rules! select_versions {
    ($tail:literal) => {
        concat!(
            "SELECT v.id, v.version_number, coalesce(v.filename, b.filename) AS filename, \
             b.content_type, b.size AS size_bytes, \
             v.thumbnail_blob_id IS NOT NULL AS has_thumbnail, v.is_pinned, \
             v.id IS NOT DISTINCT FROM a.current_file_version_id AS is_current, \
             v.restored_from_version, u.id AS author_id, u.display_name AS author_name, \
             to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
               AS created_at, \
             to_char(v.superseded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
               AS superseded_at, \
             CASE WHEN v.id IS DISTINCT FROM a.current_file_version_id AND NOT v.is_pinned \
                   AND v.superseded_at IS NOT NULL \
               THEN to_char(greatest(v.superseded_at + interval '720 hours', \
                        v.unpinned_at + interval '24 hours') AT TIME ZONE 'UTC', \
                    'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
             END AS kept_until \
             FROM workspace_file_versions v \
             JOIN workspace_assets a ON a.org_id = v.org_id AND a.id = v.asset_id \
             JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
             LEFT JOIN users u ON u.id = v.created_by \
             WHERE v.org_id = $1 AND v.asset_id = $2 ",
            $tail
        )
    };
}

/// Up to `limit` versions of one file with a number below `below`, newest first. The author
/// comes in the same statement, however many there are.
pub(super) async fn load_versions_below(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    below: Option<i32>,
    limit: i64,
) -> Result<Vec<FileVersion>, WorkspaceError> {
    let rows: Vec<VersionRow> = sqlx::query_as(select_versions!(
        "AND ($3::int IS NULL OR v.version_number < $3) ORDER BY v.version_number DESC LIMIT $4"
    ))
    .bind(org_id)
    .bind(asset_id)
    .bind(below)
    .bind(limit)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(FileVersion::from).collect())
}

/// One version of one file.
pub(super) async fn load_version(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    version_id: Uuid,
) -> Result<Option<FileVersion>, WorkspaceError> {
    let row: Option<VersionRow> = sqlx::query_as(select_versions!("AND v.id = $3"))
        .bind(org_id)
        .bind(asset_id)
        .bind(version_id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(FileVersion::from))
}
