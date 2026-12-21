//! The validated asset list query: which view, which filters, which sort, how many, and
//! the one runner every view module shares (cursor binding, keyset paging, per-row views).

use std::collections::{HashMap, HashSet};

use achilles_core::asset_kind::AssetKind;
use achilles_perm::{ObjectRef, ObjectType, Relation};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::AssetRow;
use crate::assets::grants::AssetRole;
use crate::assets::view::{AccessContext, FileSummaryView, asset_view};
use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;
use crate::lists::AssetPage;
use crate::lists::cursor::{AssetCursor, CURSOR_VERSION, decode_asset, encode_asset, is_rfc3339};

/// The list a caller asked for. `spaceId` is a filter on every view, never a variant.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum View {
    MyDrive,
    SharedWithMe,
    Starred,
    Space,
    Trash,
}

impl View {
    /// The canonical cursor spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MyDrive => "my_drive",
            Self::SharedWithMe => "shared_with_me",
            Self::Starred => "starred",
            Self::Space => "space",
            Self::Trash => "trash",
        }
    }
}

/// One sort key of the asset lists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetSortKey {
    UpdatedAt,
    Title,
    Owner,
    Kind,
    Space,
    TrashedAt,
}

impl AssetSortKey {
    /// The canonical cursor spelling without a direction prefix.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UpdatedAt => "updatedAt",
            Self::Title => "title",
            Self::Owner => "owner",
            Self::Kind => "kind",
            Self::Space => "space",
            Self::TrashedAt => "trashedAt",
        }
    }
}

/// A sort key with its direction. The default is `-updatedAt`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AssetSort {
    pub key: AssetSortKey,
    pub descending: bool,
}

impl Default for AssetSort {
    fn default() -> Self {
        Self {
            key: AssetSortKey::UpdatedAt,
            descending: true,
        }
    }
}

impl AssetSort {
    /// The canonical cursor spelling, with `-` for descending.
    #[must_use]
    pub fn as_str(self) -> String {
        if self.descending {
            format!("-{}", self.key.as_str())
        } else {
            self.key.as_str().to_owned()
        }
    }
}

/// A validated `GET /v1/workspace/assets` query.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetListQuery {
    pub view: View,
    pub space_id: Option<Uuid>,
    pub q: Option<String>,
    pub kinds: Vec<achilles_core::asset_kind::AssetKind>,
    pub owner_id: Option<Uuid>,
    pub sort: AssetSort,
    pub limit: i64,
}

fn invalid_cursor() -> WorkspaceError {
    WorkspaceError::field("/cursor", "invalid", "Cursor is invalid.")
}

/// The canonical filter string a cursor binds: view, spaceId, q, sorted kinds, ownerId.
fn canonical_filters(query: &AssetListQuery) -> String {
    let mut kinds: Vec<&str> = query.kinds.iter().map(|kind| kind.as_str()).collect();
    kinds.sort_unstable();
    kinds.dedup();
    format!(
        "view={};spaceId={};q={};kind={};ownerId={}",
        query.view.as_str(),
        query.space_id.map_or_else(String::new, |id| id.to_string()),
        query.q.as_deref().unwrap_or(""),
        kinds.join(","),
        query.owner_id.map_or_else(String::new, |id| id.to_string()),
    )
}

/// Escapes the LIKE wildcards in a title search so `%`, `_` and `\` match literally.
fn escape_like(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

/// One list row as the query reads it: the `AssetRow` fields, the microsecond-precision
/// `updated_at` the cursor carries, the Space sort key (a Space name the caller may
/// see, or empty, so a cursor never names an unseen Space), the microsecond-precision
/// `trashed_at` the Trash cursor carries (empty outside Trash), and the joined file summary.
#[derive(sqlx::FromRow)]
struct RawListRow {
    id: Uuid,
    org_id: Uuid,
    kind: String,
    title: String,
    owner_id: Uuid,
    owner_display_name: String,
    space_id: Option<Uuid>,
    space_name: Option<String>,
    trashed_at: Option<String>,
    purge_at: Option<String>,
    created_at: String,
    updated_at: String,
    updated_sort_key: String,
    space_sort_key: String,
    trashed_sort_key: String,
    file_size_bytes: Option<i64>,
    file_content_type: Option<String>,
    file_has_thumbnail: Option<bool>,
    file_version_id: Option<Uuid>,
    ai_excluded: bool,
}

struct ListRow {
    row: AssetRow,
    updated_sort_key: String,
    space_sort_key: String,
    file_summary: Option<FileSummaryView>,
    trashed_sort_key: String,
}

fn list_row_of(row: RawListRow) -> ListRow {
    // The CHECK constraint makes an unknown stored kind unreachable; fall back to Doc
    // rather than failing the read, as `assets::row` does.
    let kind = AssetKind::parse(&row.kind).unwrap_or(AssetKind::Doc);
    // The joined summary is null unless the asset is a file with a current version.
    let file_summary = match (
        kind,
        row.file_size_bytes,
        row.file_content_type,
        row.file_has_thumbnail,
        row.file_version_id,
    ) {
        (
            AssetKind::File,
            Some(size_bytes),
            Some(content_type),
            Some(has_thumbnail),
            Some(current_version_id),
        ) => Some(FileSummaryView {
            current_version_id,
            size_bytes,
            content_type,
            has_thumbnail,
        }),
        _ => None,
    };
    ListRow {
        row: AssetRow {
            id: row.id,
            org_id: row.org_id,
            kind,
            title: row.title,
            owner_id: row.owner_id,
            owner_display_name: row.owner_display_name,
            space_id: row.space_id,
            space_name: row.space_name,
            trashed_at: row.trashed_at,
            purge_at: row.purge_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            ai_excluded: row.ai_excluded,
        },
        updated_sort_key: row.updated_sort_key,
        space_sort_key: row.space_sort_key,
        file_summary,
        trashed_sort_key: row.trashed_sort_key,
    }
}

/// A direct grant exists for any of the caller's principals (`$8` types, `$9` ids).
const GRANT_EXISTS: &str = "EXISTS (SELECT 1 FROM workspace_asset_grants g \
    WHERE g.org_id = a.org_id AND g.asset_id = a.id \
      AND (g.subject_type, g.subject_id) IN \
          (SELECT unnest($8::text[]), unnest($9::uuid[])))";

/// A direct `viewer` tuple exists for any of the caller's principals (`$8`/`$9`):
/// a guest-created My Drive asset carries one under the guest subject, while a
/// pre-demotion asset carries only the old `user` tuples.
const VIEWER_TUPLE_EXISTS: &str = "EXISTS (SELECT 1 FROM permission_tuples t \
    WHERE t.org_id = a.org_id AND t.object_type = 'asset' AND t.object_id = a.id \
      AND t.relation = 'viewer' AND t.subject_relation IS NULL \
      AND (t.subject_type, t.subject_id) IN \
          (SELECT unnest($8::text[]), unnest($9::uuid[])))";

/// The Space sort expression (`$7` is the viewable Space ids): an unseen Space sorts
/// like My Drive and its name never reaches a cursor.
const SPACE_KEY: &str = "CASE WHEN a.space_id = ANY($7) THEN s.name ELSE '' END";

/// The exact SQL `run_list` executes for one view and sort, on a first page
/// (`after_cursor` false, no keyset at all) or after a cursor. Binds are in the order
/// `run_list` binds them: org, caller, space filter, search text, kinds, owner filter,
/// viewable Spaces, principal types, principal ids, cursor key 1, cursor key 2, cursor
/// id, limit + 1, manageable Spaces. Exported for generic-plan tests, as the Empty
/// Trash page SQL is.
pub fn list_sql(view: View, sort: AssetSort, after_cursor: bool) -> String {
    let join = if view == View::Starred {
        "JOIN workspace_asset_stars st ON st.org_id = a.org_id \
         AND st.asset_id = a.id AND st.user_id = $2 "
    } else {
        ""
    };
    let view_where = match view {
        View::MyDrive => "a.owner_id = $2 AND a.space_id IS NULL".to_owned(),
        View::Space => "a.space_id = $3".to_owned(),
        View::SharedWithMe => format!("a.owner_id <> $2 AND {GRANT_EXISTS}"),
        // A guest owner row alone is no viewer standing inside a Space (its tuples name
        // the guest subject only as `owner`, or the old `user` subject after a demotion):
        // a viewable Space (`$7`) or a grant still surfaces the asset.
        View::Starred => format!(
            "((a.owner_id = $2 AND NOT ('guest' = ANY($8::text[]) AND a.space_id IS NOT NULL)) \
             OR a.space_id = ANY($7) OR {GRANT_EXISTS})"
        ),
        // Only what the caller may restore: their own assets, plus any asset in a Space
        // they manage (`$14`). A guest's own asset lists only with viewer standing: on
        // its Space (`$7`) or a direct grant inside a Space, as in Starred, and a direct
        // viewer tuple in My Drive, which a pre-demotion asset lacks under the guest
        // subject. A revoked guest copy stays in the Space's Trash for its managers.
        // The viewer and grant branches sit inside the owner branch, so another owner's
        // trashed asset never lists here.
        View::Trash => format!(
            "((a.owner_id = $2 AND (NOT ('guest' = ANY($8::text[])) \
             OR a.space_id = ANY($7) \
             OR {GRANT_EXISTS} \
             OR {VIEWER_TUPLE_EXISTS})) \
             OR a.space_id = ANY($14))"
        ),
    };
    let trash_filter = if view == View::Trash {
        "a.trashed_at IS NOT NULL"
    } else {
        "a.trashed_at IS NULL"
    };
    let (cmp, dir) = if sort.descending {
        ("<", "DESC")
    } else {
        (">", "ASC")
    };
    // The keyset is a plain row comparison, never an `$10 IS NULL OR` alternative: inside an
    // `OR` a generic plan keeps the bound out of the index condition, and each page walks
    // past every newer row again (lists_keyset_pg checks the plans).
    let (keyset, order) = match sort.key {
        AssetSortKey::UpdatedAt => (
            format!("(a.updated_at, a.id) {cmp} ($10::timestamptz, $12::uuid)"),
            format!("a.updated_at {dir}, a.id {dir}"),
        ),
        AssetSortKey::Title => (
            format!("(a.title, a.id) {cmp} ($10::text, $12::uuid)"),
            format!("a.title {dir}, a.id {dir}"),
        ),
        AssetSortKey::Owner => (
            format!("(u.display_name, a.id) {cmp} ($10::text, $12::uuid)"),
            format!("u.display_name {dir}, a.id {dir}"),
        ),
        AssetSortKey::Kind => (
            format!("(a.kind, a.title, a.id) {cmp} ($10::text, $11::text, $12::uuid)"),
            format!("a.kind {dir}, a.title {dir}, a.id {dir}"),
        ),
        AssetSortKey::Space => (
            format!("({SPACE_KEY}, a.id) {cmp} ($10::text, $12::uuid)"),
            format!("{SPACE_KEY} {dir}, a.id {dir}"),
        ),
        AssetSortKey::TrashedAt => (
            format!("(a.trashed_at, a.id) {cmp} ($10::timestamptz, $12::uuid)"),
            format!("a.trashed_at {dir}, a.id {dir}"),
        ),
    };
    let keyset = if after_cursor {
        format!("AND {keyset} ")
    } else {
        String::new()
    };
    format!(
        "SELECT a.id AS id, a.org_id AS org_id, a.kind AS kind, a.title AS title, \
         a.owner_id AS owner_id, \
         u.display_name AS owner_display_name, a.space_id AS space_id, s.name AS space_name, \
         to_char(a.trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
           AS trashed_at, \
         to_char(a.purge_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
           AS purge_at, \
         to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
           AS created_at, \
         to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
           AS updated_at, \
         to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
           AS updated_sort_key, \
         {SPACE_KEY} AS space_sort_key, \
         coalesce(to_char(a.trashed_at AT TIME ZONE 'UTC', \
           'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'), '') AS trashed_sort_key, \
         b.size AS file_size_bytes, b.content_type AS file_content_type, \
         CASE WHEN fv.id IS NULL THEN NULL ELSE fv.thumbnail_blob_id IS NOT NULL END \
           AS file_has_thumbnail, \
         fv.id AS file_version_id, \
         a.ai_excluded AS ai_excluded \
         FROM workspace_assets a \
         JOIN users u ON u.id = a.owner_id \
         LEFT JOIN workspace_spaces s ON s.org_id = a.org_id AND s.id = a.space_id \
         LEFT JOIN workspace_file_versions fv \
           ON fv.org_id = a.org_id AND fv.asset_id = a.id AND fv.id = a.current_file_version_id \
         LEFT JOIN blobs b ON b.org_id = fv.org_id AND b.id = fv.blob_id \
         {join} \
         WHERE a.org_id = $1 AND {trash_filter} AND ({view_where}) \
           AND ($3::uuid IS NULL OR a.space_id = $3) \
           AND ($4::text IS NULL OR a.title ILIKE '%' || $4 || '%' ESCAPE '\\') \
           AND ($5::text[] = '{{}}'::text[] OR a.kind = ANY($5)) \
           AND ($6::uuid IS NULL OR a.owner_id = $6) \
           {keyset}\
         ORDER BY {order} \
         LIMIT $13"
    )
}

/// Runs one view: validates the space filter and the cursor binding, pages by keyset,
/// and computes each row's view through `assets::view::asset_view`.
pub(crate) async fn run_list(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    query: &AssetListQuery,
    cursor: Option<&str>,
    view: View,
) -> Result<AssetPage, WorkspaceError> {
    let caller = ctx.caller;
    if view == View::MyDrive && query.space_id.is_some() {
        return Err(WorkspaceError::field(
            "/spaceId",
            "invalid",
            "spaceId does not apply to My Drive.",
        ));
    }
    if view == View::Space && query.space_id.is_none() {
        return Err(WorkspaceError::field(
            "/spaceId",
            "invalid",
            "spaceId is required for this view.",
        ));
    }
    if let Some(space_id) = query.space_id {
        let space = ObjectRef::new(ObjectType::new("space")?, space_id)?;
        let viewer = Relation::new("viewer")?;
        if !ctx
            .perm
            .check_on(
                &mut *conn,
                caller.org()?,
                &caller.subject()?,
                &viewer,
                &space,
            )
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
    }
    if query.limit < 1 {
        return Err(WorkspaceError::field(
            "/limit",
            "invalid",
            "Use a whole number of at least 1.",
        ));
    }
    let limit = query.limit.min(100);
    // Trash always reads newest `trashed_at` first, whatever sort was asked for.
    let sort = if view == View::Trash {
        AssetSort {
            key: AssetSortKey::TrashedAt,
            descending: true,
        }
    } else {
        query.sort
    };

    let filters = canonical_filters(query);
    let sort_name = sort.as_str();
    let (cursor_k1, cursor_k2, cursor_id): (Option<String>, Option<String>, Option<Uuid>) =
        match cursor {
            None => (None, None, None),
            Some(raw) if sort.key == AssetSortKey::Kind => {
                let decoded: AssetCursor<Vec<String>> = decode_asset(raw)?;
                if decoded.s != sort_name || decoded.f != filters || decoded.k.len() != 2 {
                    return Err(invalid_cursor());
                }
                let mut k = decoded.k.into_iter();
                let (first, second) = (k.next(), k.next());
                (first, second, Some(decoded.id))
            }
            Some(raw) => {
                let decoded: AssetCursor<String> = decode_asset(raw)?;
                if decoded.s != sort_name || decoded.f != filters {
                    return Err(invalid_cursor());
                }
                // An updatedAt or trashedAt key is cast to timestamptz in SQL; a key that is
                // not RFC 3339 would fail that cast as a 500, so it is refused as a bad cursor.
                if (sort.key == AssetSortKey::UpdatedAt || sort.key == AssetSortKey::TrashedAt)
                    && !is_rfc3339(&decoded.k)
                {
                    return Err(invalid_cursor());
                }
                (Some(decoded.k), None, Some(decoded.id))
            }
        };

    let access = AccessContext::load(conn, ctx).await?;
    let viewable: Vec<Uuid> = access.viewer_space_ids.iter().copied().collect();
    let manageable: Vec<Uuid> = access.manager_space_ids.iter().copied().collect();
    let principal_types: Vec<&str> = access
        .principals
        .items
        .iter()
        .map(|p| p.subject_type())
        .collect();
    let principal_ids: Vec<Uuid> = access
        .principals
        .items
        .iter()
        .map(|p| p.subject_id())
        .collect();

    let kind_names: Vec<&str> = query.kinds.iter().map(|kind| kind.as_str()).collect();
    let q_pattern = query.q.as_deref().map(escape_like);
    let sql = list_sql(view, sort, cursor_id.is_some());
    let rows: Vec<RawListRow> = sqlx::query_as::<_, RawListRow>(sqlx::AssertSqlSafe(sql))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(query.space_id)
        .bind(q_pattern)
        .bind(&kind_names)
        .bind(query.owner_id)
        .bind(&viewable)
        .bind(&principal_types)
        .bind(&principal_ids)
        .bind(&cursor_k1)
        .bind(&cursor_k2)
        .bind(cursor_id)
        .bind(limit + 1)
        .bind(&manageable)
        .fetch_all(&mut *conn)
        .await?;
    let mut rows: Vec<ListRow> = rows.into_iter().map(list_row_of).collect();

    let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let next_cursor = if rows.len() > page_len {
        rows.truncate(page_len);
        let last = rows.last().ok_or_else(invalid_cursor)?;
        Some(match sort.key {
            AssetSortKey::Kind => encode_asset(&AssetCursor {
                v: CURSOR_VERSION,
                s: sort_name.clone(),
                f: filters.clone(),
                k: vec![last.row.kind.as_str().to_owned(), last.row.title.clone()],
                id: last.row.id,
            })?,
            AssetSortKey::UpdatedAt => encode_asset(&AssetCursor {
                v: CURSOR_VERSION,
                s: sort_name.clone(),
                f: filters.clone(),
                k: last.updated_sort_key.clone(),
                id: last.row.id,
            })?,
            AssetSortKey::Title => encode_asset(&AssetCursor {
                v: CURSOR_VERSION,
                s: sort_name.clone(),
                f: filters.clone(),
                k: last.row.title.clone(),
                id: last.row.id,
            })?,
            AssetSortKey::Owner => encode_asset(&AssetCursor {
                v: CURSOR_VERSION,
                s: sort_name.clone(),
                f: filters.clone(),
                k: last.row.owner_display_name.clone(),
                id: last.row.id,
            })?,
            AssetSortKey::Space => encode_asset(&AssetCursor {
                v: CURSOR_VERSION,
                s: sort_name.clone(),
                f: filters.clone(),
                k: last.space_sort_key.clone(),
                id: last.row.id,
            })?,
            AssetSortKey::TrashedAt => encode_asset(&AssetCursor {
                v: CURSOR_VERSION,
                s: sort_name.clone(),
                f: filters.clone(),
                k: last.trashed_sort_key.clone(),
                id: last.row.id,
            })?,
        })
    } else {
        None
    };

    let grants = grant_roles(conn, caller.org_id, &rows, &principal_types, &principal_ids).await?;
    let stars = starred_ids(conn, caller.org_id, caller.user_id, &rows).await?;
    // Only a guest caller's owner standing reads direct viewer tuples (see
    // `assets::view`): a pre-demotion My Drive asset carries none under the
    // guest subject, so its row offers no duplicate the request would refuse.
    let guest_viewers = if access.caller_is_guest {
        guest_viewer_tuples(conn, caller.org_id, &rows, &principal_types, &principal_ids).await?
    } else {
        HashSet::new()
    };
    let data = rows
        .iter()
        .map(|entry| {
            let mut view = asset_view(
                &access,
                &entry.row,
                grants.get(&entry.row.id).copied(),
                stars.contains(&entry.row.id),
                guest_viewers.contains(&entry.row.id),
            );
            view.file_summary = entry.file_summary.clone();
            view
        })
        .collect();
    Ok(AssetPage { data, next_cursor })
}

/// The highest direct grant role per listed asset among the caller's principals.
async fn grant_roles(
    conn: &mut PgConnection,
    org_id: Uuid,
    rows: &[ListRow],
    principal_types: &[&str],
    principal_ids: &[Uuid],
) -> Result<HashMap<Uuid, AssetRole>, WorkspaceError> {
    let mut best: HashMap<Uuid, AssetRole> = HashMap::new();
    if rows.is_empty() || principal_ids.is_empty() {
        return Ok(best);
    }
    let ids: Vec<Uuid> = rows.iter().map(|entry| entry.row.id).collect();
    let granted: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT asset_id, role FROM workspace_asset_grants \
         WHERE org_id = $1 AND asset_id = ANY($2) \
           AND (subject_type, subject_id) IN \
               (SELECT unnest($3::text[]), unnest($4::uuid[]))",
    )
    .bind(org_id)
    .bind(&ids)
    .bind(principal_types)
    .bind(principal_ids)
    .fetch_all(&mut *conn)
    .await?;
    for (asset_id, role_text) in granted {
        let Some(role) = AssetRole::parse(&role_text) else {
            continue;
        };
        best.entry(asset_id)
            .and_modify(|held| *held = (*held).max(role))
            .or_insert(role);
    }
    Ok(best)
}

/// The listed assets carrying a direct `viewer` tuple for any of the caller's
/// principals: a guest owner's standing on their My Drive assets (see `run_list`).
async fn guest_viewer_tuples(
    conn: &mut PgConnection,
    org_id: Uuid,
    rows: &[ListRow],
    principal_types: &[&str],
    principal_ids: &[Uuid],
) -> Result<HashSet<Uuid>, WorkspaceError> {
    if rows.is_empty() || principal_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let ids: Vec<Uuid> = rows.iter().map(|entry| entry.row.id).collect();
    let held: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT object_id FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'asset' AND relation = 'viewer' \
           AND subject_relation IS NULL AND object_id = ANY($2) \
           AND (subject_type, subject_id) IN \
               (SELECT unnest($3::text[]), unnest($4::uuid[]))",
    )
    .bind(org_id)
    .bind(&ids)
    .bind(principal_types)
    .bind(principal_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(held.into_iter().collect())
}

/// The subset of the listed assets the caller starred.
async fn starred_ids(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    rows: &[ListRow],
) -> Result<HashSet<Uuid>, WorkspaceError> {
    if rows.is_empty() {
        return Ok(HashSet::new());
    }
    let ids: Vec<Uuid> = rows.iter().map(|entry| entry.row.id).collect();
    let starred: Vec<Uuid> = sqlx::query_scalar(
        "SELECT asset_id FROM workspace_asset_stars \
         WHERE org_id = $1 AND user_id = $2 AND asset_id = ANY($3)",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(starred.into_iter().collect())
}
