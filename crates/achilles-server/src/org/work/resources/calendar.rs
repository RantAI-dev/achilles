//! HTTP handler for read-only Work calendar marker projections.
use super::parse_filtered_query;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use achilles_tasks::resources::subscriptions::calendar_source;
use achilles_tasks::{
    Result, invalid,
    items::types::FocusFilter,
    parse_id,
    resources::projections::{
        CalendarMarker, CalendarMarkerPage, CalendarMarkersQuery, calendar_markers,
    },
};
use axum::{
    Json, Router, extract::Path, extract::State, http::StatusCode, http::Uri, routing::get,
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_calendar_markers,
        personal_markers,
        get_calendar_source,
        follow_calendar_source,
        unfollow_calendar_source
    ),
    components(schemas(CalendarMarker, CalendarMarkerPage, CalendarPreference))
)]
pub(super) struct CalendarDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/work-calendar-markers", get(list_calendar_markers))
        .route("/v1/me/work-calendar-markers", get(personal_markers))
        .route(
            "/v1/me/work-calendars/{kind}/{id}",
            get(get_calendar_source)
                .put(follow_calendar_source)
                .delete(unfollow_calendar_source),
        )
}

/// Lists deadline and publication markers for authorized items in an inclusive date range.
#[utoipa::path(
    get,
    path = "/v1/work-calendar-markers",
    params(
        ("fromOn" = String, Query, description = "Inclusive start date YYYY-MM-DD"),
        ("toOn" = String, Query, description = "Inclusive end date YYYY-MM-DD"),
        ("focusKind" = Option<String>, Query, description = "Optional product or project focus"),
        ("focusId" = Option<String>, Query, description = "Focus entity id"),
        ("limit" = Option<u32>, Query, description = "Page size"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Calendar markers", body = CalendarMarkerPage),
        (status = 400, description = "Invalid query", body = ErrorEnvelope),
        (status = 404, description = "Focus entity not found or unreadable", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_calendar_markers(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<CalendarMarkerPage>> {
    markers(s, c, uri, false).await
}

#[utoipa::path(get, path="/v1/me/work-calendar-markers",
    params(("fromOn"=String, Query),("toOn"=String, Query),("cursor"=Option<String>,Query),("limit"=Option<u32>,Query)),
    responses((status=200, body=CalendarMarkerPage)))]
async fn personal_markers(
    State(s): State<OrgState>,
    caller: OrgCaller,
    uri: Uri,
) -> Result<Json<CalendarMarkerPage>> {
    markers(s, caller.0, uri, true).await
}

async fn markers(
    s: OrgState,
    c: achilles_tasks::Caller,
    uri: Uri,
    personal: bool,
) -> Result<Json<CalendarMarkerPage>> {
    let (filters, page) = parse_filtered_query(&uri, &["fromOn", "toOn", "focusKind", "focusId"])?;
    let mut from_on = None;
    let mut to_on = None;
    let mut focus_kind = None;
    let mut focus_id = None;
    for (key, value) in filters {
        match key.as_str() {
            "fromOn" => {
                if from_on.replace(value).is_some() {
                    return Err(invalid("fromOn"));
                }
            }
            "toOn" => {
                if to_on.replace(value).is_some() {
                    return Err(invalid("toOn"));
                }
            }
            "focusKind" => {
                if focus_kind.replace(value).is_some() {
                    return Err(invalid("focusKind"));
                }
            }
            "focusId" => {
                if focus_id.replace(value).is_some() {
                    return Err(invalid("focusId"));
                }
            }
            _ => return Err(invalid(&key)),
        }
    }
    let from_on = from_on.ok_or_else(|| invalid("fromOn"))?;
    let to_on = to_on.ok_or_else(|| invalid("toOn"))?;
    let focus = match (focus_kind, focus_id) {
        (Some(kind), Some(id)) => {
            let id = parse_id(&id, "focusId")?;
            Some(match kind.as_str() {
                "product" => FocusFilter::Product(id),
                "project" => FocusFilter::Project(id),
                _ => return Err(invalid("focusKind")),
            })
        }
        (None, None) => None,
        (Some(_), None) => return Err(invalid("focusId")),
        (None, Some(_)) => return Err(invalid("focusKind")),
    };
    Ok(Json(
        calendar_markers(
            s.pool(),
            &c,
            CalendarMarkersQuery {
                personal,
                from_on,
                to_on,
                focus,
                limit: page.limit,
                cursor: page.cursor,
            },
        )
        .await?,
    ))
}

#[derive(serde::Serialize, utoipa::ToSchema)]
struct CalendarPreference {
    enabled: bool,
}

#[utoipa::path(get,path="/v1/me/work-calendars/{kind}/{id}",params(("kind"=String, Path),("id"=String,Path)),responses((status=200, body=CalendarPreference)))]
async fn get_calendar_source(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<CalendarPreference>> {
    Ok(Json(CalendarPreference {
        enabled: calendar_source(s.pool(), &c, &kind, parse_id(&id, "id")?, None).await?,
    }))
}
#[utoipa::path(put,path="/v1/me/work-calendars/{kind}/{id}",params(("kind"=String, Path),("id"=String,Path)),responses((status=204)))]
async fn follow_calendar_source(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind, id)): Path<(String, String)>,
) -> Result<StatusCode> {
    calendar_source(s.pool(), &c, &kind, parse_id(&id, "id")?, Some(true)).await?;
    Ok(StatusCode::NO_CONTENT)
}
#[utoipa::path(delete,path="/v1/me/work-calendars/{kind}/{id}",params(("kind"=String, Path),("id"=String,Path)),responses((status=204)))]
async fn unfollow_calendar_source(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind, id)): Path<(String, String)>,
) -> Result<StatusCode> {
    calendar_source(s.pool(), &c, &kind, parse_id(&id, "id")?, Some(false)).await?;
    Ok(StatusCode::NO_CONTENT)
}
