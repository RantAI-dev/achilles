//! Schedule time endpoints: an explicit, idempotent private Calendar event linked to one work item.
//! Calendar owns event access and visibility; Work stores no copied title or body and projects only
//! the caller's own blocks from authoritative Calendar reads.
use super::{paginate_owned, parse_page_query, required_request_key};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use achilles_calendar::events::time::{
    format_timestamp_ms, instant_in_window_range, parse_rfc3339_instant,
};
use achilles_calendar::events::validate::validate_create_event;
use achilles_calendar::{CalendarError, CalendarEvent, CreateEvent, EventService};
use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::ApiError;
use achilles_tasks::resources::time_blocks::{
    self, NewTimeBlock, TimeBlockSnapshot, TimeBlockStart, TimeBlockView,
};
use achilles_tasks::{Page, Result, invalid, missing, parse_id};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::get,
};
use uuid::Uuid;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_time_block, list_time_blocks),
    components(schemas(NewTimeBlock, TimeBlockView, Page<TimeBlockView>))
)]
pub(super) struct TimeBlocksDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/work-items/{itemId}/time-blocks",
        get(list_time_blocks).post(create_time_block),
    )
}

struct PreparedTimeBlock {
    input: NewTimeBlock,
    duration_minutes: i64,
}

fn normalize_time_block(mut input: NewTimeBlock) -> Result<PreparedTimeBlock> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let title = input.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 200 || title.chars().any(char::is_control) {
        return Err(invalid("/title"));
    }
    input.title = title;
    if !achilles_contacts::time_zones::is_valid(&input.time_zone) {
        return Err(invalid("/timeZone"));
    }

    let start_ts = parse_rfc3339_instant(&input.starts_at).map_err(|_| invalid("/startsAt"))?;
    let end_ts = parse_rfc3339_instant(&input.ends_at).map_err(|_| invalid("/endsAt"))?;
    if !instant_in_window_range(start_ts) {
        return Err(invalid("/startsAt"));
    }
    if !instant_in_window_range(end_ts) {
        return Err(invalid("/endsAt"));
    }
    let start_ms = start_ts.as_millisecond();
    let end_ms = end_ts.as_millisecond();
    let delta = end_ms - start_ms;
    if delta <= 0 || delta % 60_000 != 0 {
        return Err(invalid("/endsAt"));
    }
    let duration_minutes = delta / 60_000;
    if !(1..=10_080).contains(&duration_minutes) {
        return Err(invalid("/endsAt"));
    }
    input.starts_at = format_timestamp_ms(start_ts);
    input.ends_at = format_timestamp_ms(end_ts);
    Ok(PreparedTimeBlock {
        input,
        duration_minutes,
    })
}

fn calendar_input_error(err: ContactsError) -> ApiError {
    match err {
        ContactsError::Invalid(errors) => {
            let mapped = errors
                .into_iter()
                .map(|mut error| {
                    error.field = match error.field.as_str() {
                        "/startLocal" => "/startsAt".to_owned(),
                        "/durationMinutes" => "/endsAt".to_owned(),
                        _ => error.field,
                    };
                    error
                })
                .collect();
            ApiError::invalid(mapped)
        }
        other => ApiError::from(other),
    }
}

fn calendar_create_input(
    caller: &Caller,
    prepared: &PreparedTimeBlock,
    start_local: &str,
) -> Result<CreateEvent> {
    let create = CreateEvent {
        title: prepared.input.title.clone(),
        layer: Some("personal".to_owned()),
        visibility: Some("private".to_owned()),
        description: Some(String::new()),
        location: Some(String::new()),
        color: Some("emerald".to_owned()),
        attendee_ids: Some(Vec::new()),
        is_all_day: Some(false),
        start_local: Some(start_local.to_owned()),
        time_zone: Some(prepared.input.time_zone.clone()),
        duration_minutes: Some(prepared.duration_minutes),
        ..CreateEvent::default()
    };
    let valid = validate_create_event(caller.user_id, &create).map_err(calendar_input_error)?;
    let (Some(start_at), Some(end_at)) = (valid.start_at, valid.end_at) else {
        return Err(invalid("/startsAt"));
    };
    if format_timestamp_ms(start_at) != prepared.input.starts_at
        || format_timestamp_ms(end_at) != prepared.input.ends_at
    {
        return Err(invalid("/startsAt"));
    }
    Ok(create)
}

/// Converts the requested UTC instant into the event's wall clock and verifies Calendar resolves
/// the same instants back, rejecting a DST overlap that Calendar cannot represent unambiguously.
async fn prepare_calendar_input(
    state: &OrgState,
    caller: &Caller,
    prepared: &PreparedTimeBlock,
) -> Result<CreateEvent> {
    let start_local: String = sqlx::query_scalar(
        "SELECT to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .bind(&prepared.input.starts_at)
    .bind(&prepared.input.time_zone)
    .fetch_one(state.pool())
    .await
    .map_err(achilles_tasks::db)?;
    calendar_create_input(caller, prepared, &start_local)
}

async fn ensure_calendar_event(
    service: &EventService,
    caller: &Caller,
    event_id: Uuid,
    create: &CreateEvent,
    status: &str,
) -> Result<CalendarEvent> {
    match service.get(caller, event_id).await {
        Ok(event) => Ok(event),
        Err(CalendarError::Contacts(ContactsError::NotFound)) if status == "pending" => {
            match service
                .create_with_id(caller, event_id, create.clone())
                .await
            {
                Ok(event) => Ok(event),
                // A concurrent retry may have created the deterministic event id first.
                Err(err) => match service.get(caller, event_id).await {
                    Ok(event) => Ok(event),
                    Err(_) => Err(ApiError::from(err)),
                },
            }
        }
        Err(err) => Err(ApiError::from(err)),
    }
}

fn snapshot_from_event(event: &CalendarEvent) -> TimeBlockSnapshot {
    TimeBlockSnapshot {
        event_id: event.id.to_string(),
        organizer_id: event.organizer_id.to_string(),
        title: event.title.clone(),
        start_at: event.start_at.clone(),
        end_at: event.end_at.clone(),
        time_zone: event.time_zone.clone().unwrap_or_default(),
        cancelled_at: event.cancelled_at.clone(),
        updated_at: event.updated_at.clone(),
    }
}

/// Creates one private, attendee-free Calendar event for the caller and links it to the item.
/// The Idempotency-Key is durable across a lost response: retries reuse the same deterministic event.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/time-blocks",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = String, Header, description = "Command idempotency key"),
    ),
    request_body = NewTimeBlock,
    responses(
        (status = 201, description = "Time block linked to a private Calendar event", body = TimeBlockView),
        (status = 400, description = "Invalid time block payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot schedule time for this item", body = ErrorEnvelope),
        (status = 404, description = "Item or Calendar event not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Stale version, conflicting idempotency key or calendar state", body = ErrorEnvelope),
    )
)]
pub(super) async fn create_time_block(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewTimeBlock>,
) -> Result<(StatusCode, Json<TimeBlockView>)> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let key = required_request_key(&headers)?;
    let prepared = normalize_time_block(input)?;
    let create = prepare_calendar_input(&state, &caller, &prepared).await?;
    let service = state.event_service();
    let start = time_blocks::begin_time_block(
        state.pool(),
        &caller,
        item_uuid,
        key,
        prepared.input.clone(),
    )
    .await?;
    match start {
        TimeBlockStart::Replay(view) => Ok((StatusCode::CREATED, Json(*view))),
        TimeBlockStart::Proceed { event_id, status } => {
            let event =
                match ensure_calendar_event(&service, &caller, event_id, &create, &status).await {
                    Ok(event) => event,
                    Err(err) => {
                        let _ = time_blocks::discard_pending_time_block(
                            state.pool(),
                            &caller,
                            item_uuid,
                            key,
                            &prepared.input,
                        )
                        .await;
                        return Err(err);
                    }
                };
            if event.id != event_id || event.organizer_id != caller.user_id {
                return Err(missing());
            }
            let snapshot = TimeBlockSnapshot {
                event_id: event.id.to_string(),
                organizer_id: event.organizer_id.to_string(),
                title: event.title,
                start_at: event.start_at,
                end_at: event.end_at,
                time_zone: event.time_zone.unwrap_or_default(),
                cancelled_at: event.cancelled_at,
                updated_at: event.updated_at,
            };
            let view = time_blocks::finish_time_block(
                state.pool(),
                &caller,
                item_uuid,
                key,
                prepared.input,
                snapshot,
            )
            .await?;
            Ok((StatusCode::CREATED, Json(view)))
        }
    }
}

/// Lists only the caller's own time blocks for a readable work item, read live from Calendar.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/time-blocks",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("limit" = Option<u32>, Query, description = "Page size"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Caller's time blocks with authoritative Calendar fields", body = Page<TimeBlockView>),
        (status = 400, description = "Invalid query", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_time_blocks(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(item_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<TimeBlockView>>> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let page = parse_page_query(&uri, &[])?;
    let rows = time_blocks::list_time_blocks(state.pool(), &caller, item_uuid).await?;
    let service = state.event_service();
    let mut views = Vec::new();
    for mut row in rows {
        let event_id = Uuid::parse_str(&row.event_id).map_err(|_| missing())?;
        let event = match service.get(&caller, event_id).await {
            Ok(event) => event,
            Err(CalendarError::Contacts(ContactsError::NotFound)) => continue,
            Err(err) => return Err(ApiError::from(err)),
        };
        if event.organizer_id != caller.user_id {
            continue;
        }
        let status = if event.cancelled_at.is_some() {
            "cancelled"
        } else {
            "active"
        };
        if row.status != status {
            let block_id = parse_id(&row.id, "id")?;
            row = time_blocks::sync_time_block_status(state.pool(), &caller, block_id, status)
                .await?;
        }
        let snapshot = snapshot_from_event(&event);
        views.push(row.view(&snapshot));
    }
    let (data, next_cursor) = paginate_owned(views, page)?;
    Ok(Json(Page { data, next_cursor }))
}
