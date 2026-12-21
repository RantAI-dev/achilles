//! The Empty Trash candidate pages: the owner keyset page, the managed-Spaces union
//! page, and the guest owner page whose standing filter keeps a revoked guest's Space
//! copies out of the walk entirely (never examined, held-counted or refused-counted).

use uuid::Uuid;

use crate::assets::view::AccessContext;

/// One page of the caller's own Empty Trash candidates in `(trashed_at, id)` keyset
/// order, newest first, for a caller who manages no Space. The cursor bound is a plain
/// row comparison with no `IS NULL` alternative: wrapped in an `OR`, the planner keeps
/// it out of the index condition under a generic plan and filters rows the index scan
/// walks past on every page. The first page binds `+infinity` and the nil uuid, so the
/// bound admits every trashed row and stays an index condition from the start. The
/// owner predicate is part of the index condition on
/// `idx_workspace_assets_org_owner_trashed_at`, so under a generic plan the scan reads
/// only this owner's index entries instead of walking the org's whole Trash behind
/// `idx_workspace_assets_org_trashed_at` and filtering everyone else's rows out.
pub const EMPTY_TRASH_PAGE_SQL: &str = "SELECT a.id, \
     to_char(a.trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
     FROM workspace_assets a \
     WHERE a.org_id = $1 AND a.owner_id = $2 AND a.trashed_at IS NOT NULL \
       AND (a.trashed_at, a.id) < ($3::timestamptz, $4::uuid) \
     ORDER BY a.trashed_at DESC, a.id DESC LIMIT $5";

/// One page of Empty Trash candidates for a caller who manages Spaces: the owner's own
/// branch on the owner index, unioned with a per-Space lateral branch over the managed
/// Spaces (`owner_id <> $2` keeps the branches disjoint, so no row is read twice), each
/// branch keyset-bounded and limited to one page, merged newest first. The merge needs
/// at most one page from each branch — and at most one page from any one Space, because
/// the merged page is one page — so a merged short page means every branch ran out. The
/// lateral reads each Space through the partial
/// `idx_workspace_assets_org_space_trashed_at` index with its own keyset bound and
/// limit: a managed Space with no trashed rows (or only old ones) costs one index
/// descent, instead of the whole-org scan a single `space_id = ANY(...)` branch walks
/// when the managed Spaces' rows sit behind the org's Trash in keyset order. The
/// `owner_id <> $2` filter can only remove the caller's own rows in those Spaces,
/// which the owner branch already returned.
pub const EMPTY_TRASH_PAGE_SPACES_SQL: &str = "SELECT id, \
     to_char(trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
     FROM ( \
       (SELECT a.id AS id, a.trashed_at AS trashed_at FROM workspace_assets a \
        WHERE a.org_id = $1 AND a.owner_id = $2 AND a.trashed_at IS NOT NULL \
          AND (a.trashed_at, a.id) < ($4::timestamptz, $5::uuid) \
        ORDER BY a.trashed_at DESC, a.id DESC LIMIT $6) \
       UNION ALL \
       (SELECT s.id AS id, s.trashed_at AS trashed_at \
        FROM unnest($3::uuid[]) AS sp(space_id) \
        CROSS JOIN LATERAL ( \
          SELECT a.id, a.trashed_at FROM workspace_assets a \
          WHERE a.org_id = $1 AND a.space_id = sp.space_id AND a.owner_id <> $2 \
            AND a.trashed_at IS NOT NULL \
            AND (a.trashed_at, a.id) < ($4::timestamptz, $5::uuid) \
          ORDER BY a.trashed_at DESC, a.id DESC LIMIT $6) s) \
     ) merged ORDER BY trashed_at DESC, id DESC LIMIT $6";

/// The guest form of [`EMPTY_TRASH_PAGE_SQL`]: the same owner keyset predicate (the
/// index condition is unchanged), plus the standing filter the Trash view applies to a
/// guest's own assets — a direct viewer tuple in My Drive (which a pre-demotion asset
/// lacks under the guest subject), a viewable Space (`$6`) inside a Space, or a direct
/// grant to one of the caller's principals (`$7`/`$8`). A revoked guest's Space copy
/// never enters the walk, so it is not examined, held-counted or refused-counted
/// either; the locked-row `may_trash_on` re-judgment in `purge_once_for` still guards
/// races.
pub const EMPTY_TRASH_GUEST_PAGE_SQL: &str = "SELECT a.id, \
     to_char(a.trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
     FROM workspace_assets a \
     WHERE a.org_id = $1 AND a.owner_id = $2 AND a.trashed_at IS NOT NULL \
       AND (a.trashed_at, a.id) < ($3::timestamptz, $4::uuid) \
       AND ((a.space_id IS NULL AND EXISTS ( \
         SELECT 1 FROM permission_tuples t \
         WHERE t.org_id = a.org_id AND t.object_type = 'asset' AND t.object_id = a.id \
           AND t.relation = 'viewer' AND t.subject_relation IS NULL \
           AND (t.subject_type, t.subject_id) IN \
               (SELECT unnest($7::text[]), unnest($8::uuid[])))) \
        OR a.space_id = ANY($6::uuid[]) OR EXISTS ( \
         SELECT 1 FROM workspace_asset_grants g \
         WHERE g.org_id = a.org_id AND g.asset_id = a.id \
           AND (g.subject_type, g.subject_id) IN \
               (SELECT unnest($7::text[]), unnest($8::uuid[])))) \
     ORDER BY a.trashed_at DESC, a.id DESC LIMIT $5";

/// What one Empty Trash call may walk: the Spaces the caller manages and, for a guest,
/// the viewable Spaces and principals their standing filter reads. Loaded once, in the
/// scope-loading transaction, so the walk's page reads need no second listing.
pub(crate) struct TrashScope {
    pub(crate) manageable: Vec<Uuid>,
    pub(crate) is_guest: bool,
    pub(crate) guest_viewable: Vec<Uuid>,
    pub(crate) guest_types: Vec<&'static str>,
    pub(crate) guest_ids: Vec<Uuid>,
}

impl TrashScope {
    pub(crate) fn from_access(is_guest: bool, access: &AccessContext) -> Self {
        let manageable: Vec<Uuid> = access.manager_space_ids.iter().copied().collect();
        if !is_guest {
            return Self {
                manageable,
                is_guest: false,
                guest_viewable: Vec::new(),
                guest_types: Vec::new(),
                guest_ids: Vec::new(),
            };
        }
        Self {
            manageable,
            is_guest: true,
            guest_viewable: access.viewer_space_ids.iter().copied().collect(),
            guest_types: access
                .principals
                .items
                .iter()
                .map(|principal| principal.subject_type())
                .collect(),
            guest_ids: access
                .principals
                .items
                .iter()
                .map(|principal| principal.subject_id())
                .collect(),
        }
    }

    /// Whether the guest owner page applies: a guest who manages no Space (guests hold
    /// no manager standing through the member routes, so this is every real guest).
    pub(crate) fn guest_page(&self) -> bool {
        self.is_guest && self.manageable.is_empty()
    }
}
