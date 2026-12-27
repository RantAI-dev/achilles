//! Read and query operations for work items: filtered keyset-paginated listing.
use super::{ACTIVE_BLOCKER, facets::WorkFacets};
pub use crate::items::detail::{get_item, load_detail};
use crate::resources::ResourceRef;
use crate::{
    Caller, Page, Result, access, begin, db, invalid,
    items::{
        has_features_tables, product_checked, project_key_checked,
        types::{
            ArchiveFilter, FocusFilter, SortField, WorkItemSort, WorkItemSummary, WorkItemsFilter,
        },
    },
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::types::Json;
use sqlx::{Arguments, AssertSqlSafe, PgConnection, PgPool, postgres::PgArguments};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

/// Helper to assemble parameterized queries starting after the four ACL parameters `$1..$4`.
struct DynamicSql {
    sql: String,
    args: PgArguments,
    next: usize,
}

impl DynamicSql {
    fn new_with_acl(caller: &Caller) -> Result<Self> {
        let mut args = PgArguments::default();
        args.add(caller.org_id).map_err(|_| invalid("/"))?;
        args.add(caller.user_id).map_err(|_| invalid("/"))?;
        args.add(caller.is_org_admin()).map_err(|_| invalid("/"))?;
        args.add(caller.is_guest()).map_err(|_| invalid("/"))?;
        Ok(Self {
            sql: String::with_capacity(2048),
            args,
            next: 5,
        })
    }

    fn push(&mut self, fragment: &str) {
        self.sql.push_str(fragment);
    }

    fn bind<T>(&mut self, value: T) -> Result<String>
    where
        T: sqlx::Encode<'static, sqlx::Postgres> + sqlx::Type<sqlx::Postgres> + Send + 'static,
    {
        let idx = self.next;
        self.next += 1;
        self.args.add(value).map_err(|_| invalid("/"))?;
        Ok(format!("${idx}"))
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct ListCursor {
    q: String,
    id: String,
    k: Option<String>,
}

fn query_fingerprint(caller: &Caller, filter: &WorkItemsFilter) -> Result<String> {
    #[derive(Serialize)]
    struct Canonical<'a> {
        org_id: Uuid,
        user_id: Uuid,
        q: &'a Option<String>,
        focus: &'a Option<FocusFilter>,
        project_ids: &'a [Uuid],
        product_ids: &'a [Uuid],
        feature_ids: &'a [Uuid],
        team_ids: &'a [Uuid],
        assignee_ids: &'a [Uuid],
        type_keys: &'a [String],
        categories: &'a [String],
        priorities: &'a [String],
        sprint_ids: &'a [Uuid],
        sources: &'a [String],
        labels: &'a [String],
        due_from_on: &'a Option<String>,
        due_to_on: &'a Option<String>,
        is_blocked: Option<bool>,
        is_unassigned: Option<bool>,
        is_unassigned_to_project: Option<bool>,
        is_unassigned_to_team: Option<bool>,
        archive: ArchiveFilter,
        sort: WorkItemSort,
    }
    let payload = Canonical {
        org_id: caller.org_id,
        user_id: caller.user_id,
        q: &filter.q,
        focus: &filter.focus,
        project_ids: &filter.project_ids,
        product_ids: &filter.product_ids,
        feature_ids: &filter.feature_ids,
        team_ids: &filter.team_ids,
        assignee_ids: &filter.assignee_ids,
        type_keys: &filter.type_keys,
        categories: &filter.categories,
        priorities: &filter.priorities,
        sprint_ids: &filter.sprint_ids,
        sources: &filter.sources,
        labels: &filter.labels,
        due_from_on: &filter.due_from_on,
        due_to_on: &filter.due_to_on,
        is_blocked: filter.is_blocked,
        is_unassigned: filter.is_unassigned,
        is_unassigned_to_project: filter.is_unassigned_to_project,
        is_unassigned_to_team: filter.is_unassigned_to_team,
        archive: filter.archive,
        sort: filter.sort,
    };
    let bytes = serde_json::to_vec(&payload).map_err(|_| invalid("cursor"))?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

fn decode_cursor(raw: &str, expected_fingerprint: &str) -> Result<(Uuid, Option<String>)> {
    let bytes = hex::decode(raw).map_err(|_| invalid("cursor"))?;
    let parsed: ListCursor = serde_json::from_slice(&bytes).map_err(|_| invalid("cursor"))?;
    if parsed.q != expected_fingerprint {
        return Err(invalid("cursor"));
    }
    let id = Uuid::parse_str(&parsed.id).map_err(|_| invalid("cursor"))?;
    Ok((id, parsed.k))
}

fn encode_cursor(fingerprint: &str, row: &SummaryRow, sort: WorkItemSort) -> Option<String> {
    let key = match sort.field {
        SortField::DueOn => row.due_on.clone(),
        SortField::CreatedAt => Some(row.created_at_micros.to_string()),
        SortField::UpdatedAt => Some(row.updated_at_micros.to_string()),
        SortField::Priority => Some(row.priority_rank.to_string()),
        SortField::Title => Some(row.title.to_lowercase()),
        SortField::Key => Some(row.key.clone()),
        SortField::Rank => Some(row.rank_text.clone()),
        SortField::Id => None,
    };
    let cursor = ListCursor {
        q: fingerprint.to_owned(),
        id: row.id.clone(),
        k: key,
    };
    serde_json::to_vec(&cursor).ok().map(hex::encode)
}

#[derive(sqlx::FromRow)]
struct SummaryRow {
    #[sqlx(default)]
    facets: Option<Json<WorkFacets>>,
    #[sqlx(default)]
    origin: Option<Json<ResourceRef>>,
    id: String,
    key: String,
    title: String,
    type_key: String,
    category: String,
    priority: String,
    project_id: Option<String>,
    team_id: Option<String>,
    parent_id: Option<String>,
    assignee_id: Option<String>,
    reporter_id: String,
    start_on: Option<String>,
    due_on: Option<String>,
    publish_on: Option<String>,
    published_at: Option<String>,
    labels: Vec<String>,
    is_archived: bool,
    is_blocked: bool,
    has_restricted_blockers: bool,
    child_done_count: i64,
    child_total_count: i64,
    version: i64,
    created_at: String,
    updated_at: String,
    created_at_micros: i64,
    updated_at_micros: i64,
    priority_rank: i32,
    rank_text: String,
}

impl From<SummaryRow> for WorkItemSummary {
    fn from(r: SummaryRow) -> Self {
        Self {
            facets: r.facets.map(|v| v.0),
            id: r.id,
            key: r.key,
            title: r.title,
            type_key: r.type_key,
            category: r.category,
            priority: r.priority,
            project_id: r.project_id,
            team_id: r.team_id,
            parent_id: r.parent_id,
            assignee_id: r.assignee_id,
            reporter_id: r.reporter_id,
            start_on: r.start_on,
            due_on: r.due_on,
            publish_on: r.publish_on,
            published_at: r.published_at,
            labels: r.labels,
            is_archived: r.is_archived,
            is_blocked: r.is_blocked,
            has_restricted_blockers: r.has_restricted_blockers,
            child_done_count: r.child_done_count,
            child_total_count: r.child_total_count,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

fn product_attribution_clause(product_param: &str, has_features: bool) -> String {
    let product_read = access::PRODUCT_READ;
    let feature_branch = if has_features {
        format!(
            " OR EXISTS (
                SELECT 1 FROM work_features wf
                JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
                JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
                WHERE wf.org_id = $1 AND wf.item_id = w.id AND f.product_id = ANY({product_param}) AND {product_read}
            )"
        )
    } else {
        String::new()
    };
    format!(
        "(EXISTS (
            SELECT 1 FROM work_products wp
            JOIN products p ON p.org_id = wp.org_id AND p.id = wp.product_id
            WHERE wp.org_id = $1 AND wp.item_id = w.id AND wp.product_id = ANY({product_param}) AND {product_read}
        ){feature_branch} OR EXISTS (
            SELECT 1 FROM project_products pp
            JOIN products p ON p.org_id = pp.org_id AND p.id = pp.product_id
            WHERE pp.org_id = $1 AND pp.project_id = w.project_id AND pp.product_id = ANY({product_param}) AND {product_read}
              AND (pp.mode = 'all' OR EXISTS (
                  SELECT 1 FROM project_product_items ppi
                  WHERE ppi.org_id = $1 AND ppi.project_id = pp.project_id
                    AND ppi.product_id = pp.product_id AND ppi.item_id = w.id
              ))
        ))"
    )
}

fn priority_case(alias: &str) -> String {
    format!(
        "CASE {alias}.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END"
    )
}

fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Lists authorized work items with deduplicated product attribution and opaque keyset pagination.
pub async fn list_items<F: Future<Output = bool> + Send>(
    pool: &PgPool,
    caller: &Caller,
    mut filter: WorkItemsFilter,
    may_open: impl Fn(ResourceRef) -> F + Send + Sync,
) -> Result<Page<WorkItemSummary>> {
    let fingerprint = query_fingerprint(caller, &filter)?;
    let limit = if filter.limit == 0 {
        50
    } else {
        filter.limit.clamp(1, 100) as usize
    };
    let mut data = Vec::with_capacity(limit);
    let mut last_visible = None;
    // A source filter can match a link that the caller can no longer see. Count only
    // readable matches, including the lookahead used to decide whether to issue a cursor.
    loop {
        let candidates = list_candidates(pool, caller, filter.clone(), &fingerprint, limit).await?;
        let exhausted = candidates.len() <= limit;
        for mut row in candidates {
            if filter.sources.is_empty() && data.len() == limit {
                return Ok(Page {
                    data,
                    next_cursor: last_visible,
                });
            }
            let cursor = encode_cursor(&fingerprint, &row, filter.sort);
            filter.cursor.clone_from(&cursor);
            let sources = match row.origin.take() {
                None => vec!["personal".to_owned()],
                Some(Json(source)) if may_open(source.clone()).await => {
                    let base =
                        source.resource_type == "base" && source.source_module == "workspace";
                    let mut names = vec![source.source_module];
                    if base {
                        names.push("base".to_owned());
                    }
                    names
                }
                Some(_) if filter.sources.is_empty() => vec![],
                Some(_) => continue,
            };
            if data.len() == limit {
                return Ok(Page {
                    data,
                    next_cursor: last_visible,
                });
            }
            if let Some(facets) = &mut row.facets {
                facets.sources = sources;
            }
            last_visible = cursor;
            data.push(WorkItemSummary::from(row));
        }
        if exhausted {
            return Ok(Page {
                data,
                next_cursor: None,
            });
        }
    }
}

async fn list_candidates(
    pool: &PgPool,
    caller: &Caller,
    filter: WorkItemsFilter,
    fingerprint: &str,
    limit: usize,
) -> Result<Vec<SummaryRow>> {
    if filter.is_unassigned == Some(true) && !filter.assignee_ids.is_empty() {
        return Err(invalid("isUnassigned"));
    }
    if filter.is_unassigned_to_project == Some(true) && !filter.project_ids.is_empty() {
        return Err(invalid("isUnassignedToProject"));
    }
    if filter.is_unassigned_to_team == Some(true) && !filter.team_ids.is_empty() {
        return Err(invalid("isUnassignedToTeam"));
    }
    if let (Some(from), Some(to)) = (filter.due_from_on.as_deref(), filter.due_to_on.as_deref())
        && from > to
    {
        return Err(invalid("dueToOn"));
    }
    let cursor = filter
        .cursor
        .as_deref()
        .map(|raw| decode_cursor(raw, fingerprint))
        .transpose()?;

    let mut tx = begin(pool, caller, false).await?;

    if let Some(focus) = &filter.focus {
        match *focus {
            FocusFilter::Product(pid) => product_checked(&mut tx, caller, pid, true).await?,
            FocusFilter::Project(pid) => {
                let _ = project_key_checked(&mut tx, caller, pid, false).await?;
            }
        }
    }

    let has_features = has_features_tables(&mut tx).await?;

    if !filter.feature_ids.is_empty() && !has_features {
        return Ok(Vec::new());
    }
    let item_read = access::item_read();
    let mut qb = DynamicSql::new_with_acl(caller)?;
    let prio_expr = priority_case("w");
    let facets = super::facets::projection();

    qb.push(&format!(
        "SELECT w.id::text, w.key, w.title, w.type_key, w.category, w.priority,
            w.project_id::text, w.team_id::text, w.parent_id::text,
            w.assignee_id::text, w.reporter_id::text,
            to_char(w.start_on, 'YYYY-MM-DD') AS start_on,
            to_char(w.due_on, 'YYYY-MM-DD') AS due_on,
            to_char(w.publish_on, 'YYYY-MM-DD') AS publish_on,
            to_char(w.published_at AT TIME ZONE 'UTC', '{TS_FMT}') AS published_at,
            w.labels, w.is_archived, {facets},
            {ACTIVE_BLOCKER} AS is_blocked,
            EXISTS (
                SELECT 1 FROM work_relations r
                JOIN tasks t ON t.org_id = r.org_id AND t.id = r.target_id
                WHERE r.org_id = w.org_id AND r.source_id = w.id AND r.kind = 'requires'
                  AND NOT EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = t.id AND {item_read})
            ) AS has_restricted_blockers,
            (SELECT COUNT(*) FROM tasks c
             WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived AND c.category = 'done'
               AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = c.id AND {item_read})
            ) AS child_done_count,
            (SELECT COUNT(*) FROM tasks c
             WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived
               AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = c.id AND {item_read})
            ) AS child_total_count,
            w.version,
            to_char(w.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(w.updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at,
            (EXTRACT(EPOCH FROM w.created_at) * 1000000)::bigint AS created_at_micros,
            (EXTRACT(EPOCH FROM w.updated_at) * 1000000)::bigint AS updated_at_micros,
            ({prio_expr})::int AS priority_rank,
            w.rank::text AS rank_text
         FROM tasks w
         WHERE w.org_id = $1 AND ($3::boolean IS NOT NULL) AND {item_read}"
    ));

    if !filter.sources.is_empty() {
        let (modules, include_personal, include_base_asset) =
            crate::resources::links::source_filter_terms(&filter.sources);
        let mut origin_parts = Vec::new();
        if !modules.is_empty() {
            let p = qb.bind(modules)?;
            origin_parts.push(format!(
                "l.source_module = ANY({p}) OR l.resource_type = ANY({p})"
            ));
        }
        if include_base_asset {
            origin_parts
                .push("(l.source_module = 'workspace' AND l.resource_type = 'base')".to_owned());
        }
        let mut parts: Vec<String> = Vec::new();
        if !origin_parts.is_empty() {
            parts.push(format!(
                "EXISTS (
                    SELECT 1 FROM work_resource_links l
                    WHERE l.org_id = $1 AND l.item_id = w.id AND l.removed_at IS NULL
                      AND l.relation = 'origin' AND ({})
                )",
                origin_parts.join(" OR ")
            ));
        }
        if include_personal {
            parts.push(
                "NOT EXISTS (
                    SELECT 1 FROM work_resource_links l
                    WHERE l.org_id = $1 AND l.item_id = w.id AND l.removed_at IS NULL
                      AND l.relation = 'origin'
                )"
                .to_owned(),
            );
        }
        if parts.is_empty() {
            return Ok(Vec::new());
        }
        qb.push(" AND (");
        qb.push(&parts.join(" OR "));
        qb.push(")");
    }

    // The project can be restored without mutating the archive flag of any individual item.
    if !matches!(filter.archive, ArchiveFilter::Include) {
        qb.push(if matches!(filter.archive, ArchiveFilter::Exclude) {
            " AND NOT "
        } else {
            " AND "
        });
        qb.push(
            "(w.is_archived OR EXISTS (SELECT 1 FROM task_projects ap
            WHERE ap.org_id = w.org_id AND ap.id = w.project_id AND ap.state = 'archived'))",
        );
    }

    if let Some(ref q) = filter.q {
        let pattern = format!("%{}%", escape_like(q));
        let p = qb.bind(pattern)?;
        qb.push(&format!(
            " AND (w.title ILIKE {p} ESCAPE '\\' OR w.key ILIKE {p} ESCAPE '\\'
              OR w.description ILIKE {p} ESCAPE '\\' OR EXISTS (
                  SELECT 1 FROM unnest(w.labels) AS label WHERE label ILIKE {p} ESCAPE '\\'
              ))"
        ));
    }

    if let Some(focus) = &filter.focus {
        match *focus {
            FocusFilter::Project(pid) => {
                let p = qb.bind(pid)?;
                qb.push(&format!(" AND w.project_id = {p}"));
            }
            FocusFilter::Product(pid) => {
                let p = qb.bind(vec![pid])?;
                let clause = product_attribution_clause(&p, has_features);
                qb.push(" AND ");
                qb.push(&clause);
            }
        }
    }

    if !filter.project_ids.is_empty() {
        let p = qb.bind(filter.project_ids)?;
        qb.push(&format!(" AND w.project_id = ANY({p})"));
    }
    if filter.is_unassigned_to_project == Some(true) {
        qb.push(" AND w.project_id IS NULL");
    } else if filter.is_unassigned_to_project == Some(false) {
        qb.push(" AND w.project_id IS NOT NULL");
    }

    if !filter.product_ids.is_empty() {
        let p = qb.bind(filter.product_ids)?;
        let clause = product_attribution_clause(&p, has_features);
        qb.push(" AND ");
        qb.push(&clause);
    }

    if !filter.feature_ids.is_empty() && has_features {
        let p = qb.bind(filter.feature_ids)?;
        let product_read = access::PRODUCT_READ;
        qb.push(&format!(
            " AND EXISTS (
                SELECT 1 FROM work_features wf
                JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
                JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
                WHERE wf.org_id = $1 AND wf.item_id = w.id AND wf.feature_id = ANY({p}) AND {product_read}
            )"
        ));
    }

    if !filter.team_ids.is_empty() {
        let p = qb.bind(filter.team_ids)?;
        qb.push(&format!(" AND w.team_id = ANY({p})"));
    }
    if filter.is_unassigned_to_team == Some(true) {
        qb.push(" AND w.team_id IS NULL");
    } else if filter.is_unassigned_to_team == Some(false) {
        qb.push(" AND w.team_id IS NOT NULL");
    }

    if !filter.assignee_ids.is_empty() {
        let p = qb.bind(filter.assignee_ids)?;
        qb.push(&format!(" AND w.assignee_id = ANY({p})"));
    }
    if filter.is_unassigned == Some(true) {
        qb.push(" AND w.assignee_id IS NULL");
    } else if filter.is_unassigned == Some(false) {
        qb.push(" AND w.assignee_id IS NOT NULL");
    }

    if !filter.type_keys.is_empty() {
        let p = qb.bind(filter.type_keys)?;
        qb.push(&format!(" AND w.type_key = ANY({p})"));
    }

    if !filter.categories.is_empty() {
        let p = qb.bind(filter.categories)?;
        qb.push(&format!(" AND w.category = ANY({p})"));
    }

    if !filter.priorities.is_empty() {
        let p = qb.bind(filter.priorities)?;
        qb.push(&format!(" AND w.priority = ANY({p})"));
    }

    if !filter.sprint_ids.is_empty() {
        let p = qb.bind(filter.sprint_ids)?;
        qb.push(&format!(" AND EXISTS (SELECT 1 FROM work_sprint_items si WHERE si.org_id=w.org_id AND si.item_id=w.id AND si.sprint_id=ANY({p}))"));
    }

    if !filter.labels.is_empty() {
        let p = qb.bind(filter.labels)?;
        qb.push(&format!(" AND w.labels && {p}"));
    }

    if let Some(from) = filter.due_from_on {
        let p = qb.bind(from)?;
        qb.push(&format!(" AND w.due_on >= {p}::text::date"));
    }
    if let Some(to) = filter.due_to_on {
        let p = qb.bind(to)?;
        qb.push(&format!(" AND w.due_on <= {p}::text::date"));
    }

    if let Some(blocked) = filter.is_blocked {
        let not = if blocked { "" } else { "NOT " };
        qb.push(&format!(" AND {not}{ACTIVE_BLOCKER}"));
    }

    if let Some((cursor_id, cursor_key)) = cursor {
        append_cursor_predicate(&mut qb, filter.sort, cursor_id, cursor_key)?;
    }

    append_order_by(&mut qb, filter.sort);

    let lim = qb.bind(limit as i64 + 1)?;
    qb.push(&format!(" LIMIT {lim}"));

    sqlx::query_as_with(AssertSqlSafe(qb.sql.as_str()), qb.args)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)
}

fn append_cursor_predicate(
    qb: &mut DynamicSql,
    sort: WorkItemSort,
    cursor_id: Uuid,
    cursor_key: Option<String>,
) -> Result<()> {
    let op = if sort.descending { "<" } else { ">" };
    let id_p = qb.bind(cursor_id)?;
    match sort.field {
        SortField::DueOn => match cursor_key {
            Some(date) => {
                let d_p = qb.bind(date)?;
                qb.push(&format!(
                    " AND ((w.due_on {op} {d_p}::text::date) OR (w.due_on = {d_p}::text::date AND w.id {op} {id_p}) OR w.due_on IS NULL)"
                ));
            }
            None => {
                qb.push(&format!(" AND (w.due_on IS NULL AND w.id {op} {id_p})"));
            }
        },
        SortField::CreatedAt => {
            let micros = cursor_key
                .as_deref()
                .and_then(|s| s.parse::<i64>().ok())
                .ok_or_else(|| invalid("cursor"))?;
            let m_p = qb.bind(micros)?;
            qb.push(&format!(
                " AND (((EXTRACT(EPOCH FROM w.created_at) * 1000000)::bigint {op} {m_p}) OR ((EXTRACT(EPOCH FROM w.created_at) * 1000000)::bigint = {m_p} AND w.id {op} {id_p}))"
            ));
        }
        SortField::UpdatedAt => {
            let micros = cursor_key
                .as_deref()
                .and_then(|s| s.parse::<i64>().ok())
                .ok_or_else(|| invalid("cursor"))?;
            let m_p = qb.bind(micros)?;
            qb.push(&format!(
                " AND (((EXTRACT(EPOCH FROM w.updated_at) * 1000000)::bigint {op} {m_p}) OR ((EXTRACT(EPOCH FROM w.updated_at) * 1000000)::bigint = {m_p} AND w.id {op} {id_p}))"
            ));
        }
        SortField::Priority => {
            let rank = cursor_key
                .as_deref()
                .and_then(|s| s.parse::<i32>().ok())
                .ok_or_else(|| invalid("cursor"))?;
            let r_p = qb.bind(rank)?;
            let expr = priority_case("w");
            qb.push(&format!(
                " AND ((({expr}) {op} {r_p}) OR (({expr}) = {r_p} AND w.id {op} {id_p}))"
            ));
        }
        SortField::Title => {
            let key = cursor_key.ok_or_else(|| invalid("cursor"))?;
            let k_p = qb.bind(key)?;
            qb.push(&format!(
                " AND ((lower(w.title) {op} {k_p}) OR (lower(w.title) = {k_p} AND w.id {op} {id_p}))"
            ));
        }
        SortField::Key => {
            let key = cursor_key.ok_or_else(|| invalid("cursor"))?;
            let k_p = qb.bind(key)?;
            qb.push(&format!(
                " AND ((w.key {op} {k_p}) OR (w.key = {k_p} AND w.id {op} {id_p}))"
            ));
        }
        SortField::Rank => {
            let rank = cursor_key.ok_or_else(|| invalid("cursor"))?;
            validate_numeric_cursor(&rank)?;
            let r_p = qb.bind(rank)?;
            qb.push(&format!(
                " AND ((w.rank {op} {r_p}::text::numeric) OR (w.rank = {r_p}::text::numeric AND w.id {op} {id_p}))"
            ));
        }
        SortField::Id => {
            qb.push(&format!(" AND w.id {op} {id_p}"));
        }
    }
    Ok(())
}

fn append_order_by(qb: &mut DynamicSql, sort: WorkItemSort) {
    let dir = if sort.descending { "DESC" } else { "ASC" };
    let prio = priority_case("w");
    match sort.field {
        SortField::DueOn => qb.push(&format!(" ORDER BY w.due_on {dir} NULLS LAST, w.id {dir}")),
        SortField::CreatedAt => qb.push(&format!(" ORDER BY w.created_at {dir}, w.id {dir}")),
        SortField::UpdatedAt => qb.push(&format!(" ORDER BY w.updated_at {dir}, w.id {dir}")),
        SortField::Priority => qb.push(&format!(" ORDER BY ({prio}) {dir}, w.id {dir}")),
        SortField::Title => qb.push(&format!(" ORDER BY lower(w.title) {dir}, w.id {dir}")),
        SortField::Key => qb.push(&format!(" ORDER BY w.key {dir}, w.id {dir}")),
        SortField::Rank => qb.push(&format!(" ORDER BY w.rank {dir}, w.id {dir}")),
        SortField::Id => qb.push(&format!(" ORDER BY w.id {dir}")),
    }
}

fn validate_numeric_cursor(raw: &str) -> Result<()> {
    let body = raw.strip_prefix('-').unwrap_or(raw);
    let mut parts = body.split('.');
    let Some(int_part) = parts.next() else {
        return Err(invalid("cursor"));
    };
    if int_part.is_empty() || !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid("cursor"));
    }
    if let Some(frac_part) = parts.next()
        && (frac_part.is_empty() || !frac_part.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(invalid("cursor"));
    }
    if parts.next().is_some() {
        return Err(invalid("cursor"));
    }
    Ok(())
}

/// Loads summary rows for a set of authorized item IDs inside an existing transaction.
pub async fn load_summaries_by_ids(
    conn: &mut PgConnection,
    caller: &Caller,
    ids: &[Uuid],
) -> Result<Vec<WorkItemSummary>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let item_read = access::item_read();
    let prio_expr = priority_case("w");
    let sql = format!(
        "SELECT w.id::text, w.key, w.title, w.type_key, w.category, w.priority,
            w.project_id::text, w.team_id::text, w.parent_id::text,
            w.assignee_id::text, w.reporter_id::text,
            to_char(w.start_on, 'YYYY-MM-DD') AS start_on,
            to_char(w.due_on, 'YYYY-MM-DD') AS due_on,
            to_char(w.publish_on, 'YYYY-MM-DD') AS publish_on,
            to_char(w.published_at AT TIME ZONE 'UTC', '{TS_FMT}') AS published_at,
            w.labels, w.is_archived,
            {ACTIVE_BLOCKER} AS is_blocked,
            EXISTS (
                SELECT 1 FROM work_relations r
                JOIN tasks t ON t.org_id = r.org_id AND t.id = r.target_id
                WHERE r.org_id = w.org_id AND r.source_id = w.id AND r.kind = 'requires'
                  AND NOT EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = t.id AND {item_read})
            ) AS has_restricted_blockers,
            (SELECT COUNT(*) FROM tasks c
             WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived AND c.category = 'done'
               AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = c.id AND {item_read})
            ) AS child_done_count,
            (SELECT COUNT(*) FROM tasks c
             WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived
               AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = c.id AND {item_read})
            ) AS child_total_count,
            w.version,
            to_char(w.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(w.updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at,
            (EXTRACT(EPOCH FROM w.created_at) * 1000000)::bigint AS created_at_micros,
            (EXTRACT(EPOCH FROM w.updated_at) * 1000000)::bigint AS updated_at_micros,
            ({prio_expr})::int AS priority_rank,
            w.rank::text AS rank_text
         FROM tasks w
         WHERE w.org_id = $1 AND w.id = ANY($5) AND ($3::boolean IS NOT NULL) AND {item_read}
         ORDER BY w.id"
    );
    let rows: Vec<SummaryRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(ids)
        .fetch_all(conn)
        .await
        .map_err(db)?;
    Ok(rows.into_iter().map(WorkItemSummary::from).collect())
}
