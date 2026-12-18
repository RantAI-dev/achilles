//! HTTP handler for read-only Work calendar marker projections.
use super::parse_filtered_query;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use achilles_tasks::{
    Result, invalid,
    items::types::FocusFilter,
    parse_id,
    resources::projections::{
        CalendarMarker, CalendarMarkerPage, CalendarMarkersQuery, calendar_markers,
    },
};
use axum::{Json, Router, extract::State, http::Uri, routing::get};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_calendar_markers),
    components(schemas(CalendarMarker, CalendarMarkerPage))
)]
pub(super) struct CalendarDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route("/v1/work-calendar-markers", get(list_calendar_markers))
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
