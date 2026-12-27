//! Comment mentions: validation against the shared `item_read` rule and candidate lookup.
use crate::{Caller, Page, Result, access, begin, db, invalid};
use achilles_core::error::{ApiError, FieldError};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

/// One active organization member who can be mentioned on a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MentionCandidate {
    pub id: String,
    pub display_name: String,
    pub is_guest: bool,
}

/// Query parameters for `GET /v1/work-items/{itemId}/mention-candidates`.
#[derive(Debug, Clone, Default)]
pub struct MentionCandidatesQuery {
    pub q: Option<String>,
    pub limit: i64,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct CandidateCursor {
    n: String,
    id: String,
}

fn invalid_mentions() -> ApiError {
    ApiError::invalid(vec![FieldError {
        field: "/mentionIds".to_owned(),
        code: "invalid_value".into(),
        message: "Every mentioned user must be an active member who can read this work item."
            .into(),
    }])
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

/// Shared visibility rule for both mention candidate listing and comment mention validation.
/// Evaluates `access::item_read` per candidate and restricts guest callers to participants
/// (assignee, reporter, watchers, commenters) so guests cannot probe hidden directory members.
fn mentionable_clause(caller_is_guest: bool) -> String {
    let item_read = access::item_read_for(
        "$1",
        "om.user_id",
        "om.role IN ('owner', 'admin')",
        "om.role = 'guest'",
    );
    if caller_is_guest {
        format!(
            "({item_read}) AND (
                w.assignee_id IS NOT DISTINCT FROM om.user_id
                OR w.reporter_id = om.user_id
                OR EXISTS (
                    SELECT 1 FROM work_watchers ww
                    WHERE ww.org_id = $1 AND ww.item_id = w.id AND ww.user_id = om.user_id
                )
                OR EXISTS (
                    SELECT 1 FROM work_comments wc
                    WHERE wc.org_id = $1 AND wc.item_id = w.id AND wc.actor_id = om.user_id
                )
            )"
        )
    } else {
        item_read
    }
}

/// Parses, deduplicates (preserving first order), and validates `mention_ids` for `item_id`.
/// Every id must satisfy the same visibility rule as [`list_mention_candidates`].
pub async fn validate_comment_mentions(
    conn: &mut PgConnection,
    caller: &Caller,
    item_id: Uuid,
    raw_ids: &[String],
) -> Result<Vec<Uuid>> {
    if raw_ids.len() > 50 {
        return Err(invalid("/mentionIds"));
    }
    let mut deduped = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let uid = Uuid::parse_str(raw).map_err(|_| invalid_mentions())?;
        if !deduped.contains(&uid) {
            deduped.push(uid);
        }
    }
    if deduped.is_empty() {
        return Ok(deduped);
    }

    let visible = mentionable_clause(caller.is_guest());
    let sql = format!(
        "SELECT om.user_id
         FROM org_members om
         JOIN users u ON u.id = om.user_id
         JOIN tasks w ON w.org_id = $1 AND w.id = $2
         WHERE om.org_id = $1
           AND om.user_id = ANY($3)
           AND om.deactivated_at IS NULL
           AND u.status = 'active'
           AND {visible}"
    );
    let allowed: Vec<Uuid> = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(&deduped)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;

    if allowed.len() != deduped.len() {
        return Err(invalid_mentions());
    }
    Ok(deduped)
}

#[derive(sqlx::FromRow)]
struct CandidateRow {
    id: String,
    display_name: String,
    lower_name: String,
    is_guest: bool,
}

fn decode_cursor(raw: &str) -> Result<(String, Uuid)> {
    let bytes = hex::decode(raw).map_err(|_| invalid("cursor"))?;
    let parsed: CandidateCursor = serde_json::from_slice(&bytes).map_err(|_| invalid("cursor"))?;
    let id = Uuid::parse_str(&parsed.id).map_err(|_| invalid("cursor"))?;
    Ok((parsed.n, id))
}

fn encode_cursor(row: &CandidateRow) -> Option<String> {
    let cursor = CandidateCursor {
        n: row.lower_name.clone(),
        id: row.id.clone(),
    };
    serde_json::to_vec(&cursor).ok().map(hex::encode)
}

/// Lists active members who can read `item_id`, excluding the caller, ordered by
/// `lower(displayName)` then `id`. A guest caller is only offered the item's assignee, reporter,
/// watchers and commenters.
pub async fn list_mention_candidates(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    query: MentionCandidatesQuery,
) -> Result<Page<MentionCandidate>> {
    let limit = if query.limit == 0 {
        50
    } else {
        query.limit.clamp(1, 100)
    };
    let search = match query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(trimmed) => {
            if trimmed.chars().count() > 200 {
                return Err(invalid("q"));
            }
            Some(format!("%{}%", escape_like(trimmed)))
        }
        None => None,
    };
    let cursor = query.cursor.as_deref().map(decode_cursor).transpose()?;

    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;

    let visible = mentionable_clause(caller.is_guest());

    let sql = format!(
        "SELECT om.user_id::text AS id,
                u.display_name,
                lower(u.display_name) AS lower_name,
                (om.role = 'guest') AS is_guest
         FROM org_members om
         JOIN users u ON u.id = om.user_id
         JOIN tasks w ON w.org_id = $1 AND w.id = $2
         WHERE om.org_id = $1
           AND om.user_id <> $3
           AND om.deactivated_at IS NULL
           AND u.status = 'active'
           AND {visible}
           AND ($4::text IS NULL OR u.display_name ILIKE $4 ESCAPE '\\')
           AND ($5::text IS NULL OR lower(u.display_name) > $5 OR (lower(u.display_name) = $5 AND om.user_id > $6))
         ORDER BY lower(u.display_name) ASC, om.user_id ASC
         LIMIT $7"
    );

    let (cursor_name, cursor_id) = match cursor {
        Some((n, id)) => (Some(n), Some(id)),
        None => (None, None),
    };

    let mut rows: Vec<CandidateRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(caller.user_id)
        .bind(search.as_deref())
        .bind(cursor_name.as_deref())
        .bind(cursor_id)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let limit_usize = usize::try_from(limit).unwrap_or(50);
    let next_cursor = if rows.len() > limit_usize {
        rows.pop();
        rows.last().and_then(encode_cursor)
    } else {
        None
    };

    let data = rows
        .into_iter()
        .map(|r| MentionCandidate {
            id: r.id,
            display_name: r.display_name,
            is_guest: r.is_guest,
        })
        .collect();

    Ok(Page { data, next_cursor })
}
