//! HTTP handlers for manual ordering (`POST /v1/work-items/{itemId}/rank`) and
//! mention candidates (`GET /v1/work-items/{itemId}/mention-candidates`).
use super::super::{OrgCaller, OrgState};
use super::{decode_query_component, set_once};
use crate::middleware::ErrorEnvelope;
use achilles_tasks::{
    Page, Result, invalid,
    items::{
        mentions::{self, MentionCandidate, MentionCandidatesQuery},
        rank::{self, RankWorkItem},
    },
    parse_id,
};
use axum::{
    Json,
    extract::{Path, State},
    http::{StatusCode, Uri},
};

/// Moves a work item immediately before or after another readable item in the organization's order.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/rank",
    params(("itemId" = String, Path, description = "Work item id")),
    request_body = RankWorkItem,
    responses(
        (status = 204, description = "Work item ranked"),
        (status = 400, description = "Invalid id, malformed body, or anchor equals item", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may read but not edit this item", body = ErrorEnvelope),
        (status = 404, description = "Item or anchor not found or not readable", body = ErrorEnvelope),
        (status = 409, description = "Item is archived or its project is not active", body = ErrorEnvelope),
    )
)]
pub(super) async fn rank_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    Json(input): Json<RankWorkItem>,
) -> Result<StatusCode> {
    let id = parse_id(&item_id, "itemId")?;
    rank::rank_item(s.pool(), &c, id, input).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lists active members who can read the work item and may be mentioned in its comments.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/mention-candidates",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("q" = Option<String>, Query, description = "Case-insensitive substring match on displayName (max 200 chars)"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque keyset cursor"),
    ),
    responses(
        (status = 200, description = "Mention candidates page", body = Page<MentionCandidate>),
        (status = 400, description = "Invalid parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Work item not found or not readable", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_item_mention_candidates(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<MentionCandidate>>> {
    let id = parse_id(&item_id, "itemId")?;
    let query = parse_mention_candidates_query(uri.query())?;
    Ok(Json(
        mentions::list_mention_candidates(s.pool(), &c, id, query).await?,
    ))
}

fn parse_mention_candidates_query(raw: Option<&str>) -> Result<MentionCandidatesQuery> {
    let mut query = MentionCandidatesQuery {
        limit: 50,
        ..MentionCandidatesQuery::default()
    };
    let mut has_limit = false;
    let Some(qs) = raw.filter(|s| !s.is_empty()) else {
        return Ok(query);
    };
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_query_component(k_raw);
        let val = decode_query_component(v_raw);
        match key.as_str() {
            "q" => {
                if val.trim().chars().count() > 200 {
                    return Err(invalid("q"));
                }
                set_once(&mut query.q, val, "q")?;
            }
            "limit" => {
                if has_limit {
                    return Err(invalid("limit"));
                }
                has_limit = true;
                let parsed: i64 = val.parse().map_err(|_| invalid("limit"))?;
                if parsed <= 0 {
                    return Err(invalid("limit"));
                }
                query.limit = parsed.min(100);
            }
            "cursor" => set_once(&mut query.cursor, val, "cursor")?,
            _ => return Err(invalid(&key)),
        }
    }
    Ok(query)
}
