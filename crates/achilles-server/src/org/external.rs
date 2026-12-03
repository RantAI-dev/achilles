//! External contacts under `/v1/contacts/external*`.

use achilles_contacts::ContactsError;
use achilles_contacts::external::{
    ContactDirection, ContactId, ContactStatus, ExternalContact as DomainContact,
    ExternalContactPerson as DomainPerson, ExternalContactService, ListExternalContactsQuery,
    RequestOutcome, parse_list_query,
};
use achilles_core::error::{ApiError, FieldError};
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::{OrgCaller, OrgState};
use crate::middleware::ErrorEnvelope;

/// Request body to initiate an external contact connection.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateExternalContactRequest {
    pub email: String,
}

impl std::fmt::Debug for CreateExternalContactRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never log personal email addresses.
        f.debug_struct("CreateExternalContactRequest")
            .field("email", &"<redacted>")
            .finish()
    }
}

/// Direction of an external contact row from the caller's perspective.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ExternalContactDirection {
    Incoming,
    Outgoing,
}

impl From<ContactDirection> for ExternalContactDirection {
    fn from(direction: ContactDirection) -> Self {
        match direction {
            ContactDirection::Incoming => Self::Incoming,
            ContactDirection::Outgoing => Self::Outgoing,
        }
    }
}

/// Lifecycle state of an external contact row.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ExternalContactStatus {
    Pending,
    Accepted,
    Blocked,
}

impl From<ContactStatus> for ExternalContactStatus {
    fn from(status: ContactStatus) -> Self {
        match status {
            ContactStatus::Pending => Self::Pending,
            ContactStatus::Accepted => Self::Accepted,
            ContactStatus::Blocked => Self::Blocked,
        }
    }
}

/// Identity details of the external contact, present on incoming, accepted, and blocked rows.
#[derive(Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalContactPerson {
    pub user_id: String,
    pub display_name: String,
    pub email: String,
    pub organization_name: String,
}

impl From<DomainPerson> for ExternalContactPerson {
    fn from(person: DomainPerson) -> Self {
        Self {
            user_id: person.user_id.to_string(),
            display_name: person.display_name,
            email: person.email,
            organization_name: person.organization_name,
        }
    }
}

/// An external contact row belonging to the signed-in caller.
#[derive(Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalContact {
    pub id: String,
    pub direction: ExternalContactDirection,
    pub status: ExternalContactStatus,
    pub email: String,
    #[schema(required = true)]
    pub contact: Option<ExternalContactPerson>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<DomainContact> for ExternalContact {
    fn from(row: DomainContact) -> Self {
        Self {
            id: row.id.to_string(),
            direction: ExternalContactDirection::from(row.direction),
            status: ExternalContactStatus::from(row.status),
            email: row.email,
            contact: row.contact.map(ExternalContactPerson::from),
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// One page of external contact connections.
#[derive(Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalContactPage {
    pub data: Vec<ExternalContact>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_external_contacts,
        request_external_contact,
        accept_external_contact,
        block_external_contact,
        delete_external_contact,
    ),
    components(schemas(
        CreateExternalContactRequest,
        ExternalContactDirection,
        ExternalContactStatus,
        ExternalContactPerson,
        ExternalContact,
        ExternalContactPage,
    ))
)]
pub(crate) struct ExternalDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/contacts/external",
            get(list_external_contacts).post(request_external_contact),
        )
        .route(
            "/v1/contacts/external/{id}",
            delete(delete_external_contact),
        )
        .route(
            "/v1/contacts/external/{id}/accept",
            post(accept_external_contact),
        )
        .route(
            "/v1/contacts/external/{id}/block",
            post(block_external_contact),
        )
}

/// Lists the caller's external contact rows, optionally filtered by status and direction.
#[utoipa::path(
    get,
    path = "/v1/contacts/external",
    params(
        ("limit" = Option<String>, Query, description = "Maximum items per page (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Pagination cursor from a previous page"),
        ("status" = Option<String>, Query, description = "Filter by status: pending, accepted, or blocked"),
        ("direction" = Option<String>, Query, description = "Filter by direction: incoming or outgoing"),
    ),
    responses(
        (status = 200, description = "A page of external contacts", body = ExternalContactPage),
        (status = 400, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access external contacts", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_external_contacts(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let query = match parse_query_params(uri.query()) {
        Ok(query) => query,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = ExternalContactService::new(state.pool().clone());
    match service.list(&caller, query).await {
        Ok(page) => (
            StatusCode::OK,
            Json(ExternalContactPage {
                data: page.data.into_iter().map(ExternalContact::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Sends an external contact request by email, or accepts a matching incoming pending request.
#[utoipa::path(
    post,
    path = "/v1/contacts/external",
    request_body = CreateExternalContactRequest,
    responses(
        (status = 200, description = "Matching incoming pending request was accepted", body = ExternalContact),
        (status = 202, description = "External contact request recorded", body = ExternalContact),
        (status = 400, description = "Invalid request body or email address", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot send external contact requests", body = ErrorEnvelope),
        (status = 409, description = "Colleague, duplicate connection, or pending limit reached", body = ErrorEnvelope),
    )
)]
pub(crate) async fn request_external_contact(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Json(body): Json<CreateExternalContactRequest>,
) -> Response {
    let service = ExternalContactService::new(state.pool().clone());
    match service.request(&caller, &body.email).await {
        Ok(RequestOutcome::Created(row)) => {
            (StatusCode::ACCEPTED, Json(ExternalContact::from(row))).into_response()
        }
        Ok(RequestOutcome::Accepted(row)) => {
            (StatusCode::OK, Json(ExternalContact::from(row))).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Accepts an incoming pending external contact request.
#[utoipa::path(
    post,
    path = "/v1/contacts/external/{id}/accept",
    params(
        ("id" = String, Path, description = "External contact connection id"),
    ),
    responses(
        (status = 200, description = "External contact request accepted", body = ExternalContact),
        (status = 400, description = "Invalid connection id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot accept external contact requests", body = ErrorEnvelope),
        (status = 404, description = "Connection not found", body = ErrorEnvelope),
        (status = 409, description = "Connection cannot be accepted in its current state", body = ErrorEnvelope),
    )
)]
pub(crate) async fn accept_external_contact(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(id): Path<String>,
) -> Response {
    let id = match ContactId::parse("id", &id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = ExternalContactService::new(state.pool().clone());
    match service.accept(&caller, id).await {
        Ok(row) => (StatusCode::OK, Json(ExternalContact::from(row))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Blocks an incoming pending request or an accepted external contact connection.
#[utoipa::path(
    post,
    path = "/v1/contacts/external/{id}/block",
    params(
        ("id" = String, Path, description = "External contact connection id"),
    ),
    responses(
        (status = 200, description = "External contact blocked", body = ExternalContact),
        (status = 400, description = "Invalid connection id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot block external contacts", body = ErrorEnvelope),
        (status = 404, description = "Connection not found", body = ErrorEnvelope),
        (status = 409, description = "Connection cannot be blocked in its current state", body = ErrorEnvelope),
    )
)]
pub(crate) async fn block_external_contact(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(id): Path<String>,
) -> Response {
    let id = match ContactId::parse("id", &id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = ExternalContactService::new(state.pool().clone());
    match service.block(&caller, id).await {
        Ok(row) => (StatusCode::OK, Json(ExternalContact::from(row))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes an external contact connection in any state (cancel, decline, remove, or unblock).
#[utoipa::path(
    delete,
    path = "/v1/contacts/external/{id}",
    params(
        ("id" = String, Path, description = "External contact connection id"),
    ),
    responses(
        (status = 204, description = "External contact connection removed"),
        (status = 400, description = "Invalid connection id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot delete external contacts", body = ErrorEnvelope),
        (status = 404, description = "Connection not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_external_contact(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(id): Path<String>,
) -> Response {
    let id = match ContactId::parse("id", &id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = ExternalContactService::new(state.pool().clone());
    match service.remove(&caller, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn parse_query_params(raw_query: Option<&str>) -> Result<ListExternalContactsQuery, ContactsError> {
    let mut limit: Option<String> = None;
    let mut cursor: Option<String> = None;
    let mut status: Option<String> = None;
    let mut direction: Option<String> = None;
    let mut decode_errors: Vec<FieldError> = Vec::new();

    for segment in raw_query.unwrap_or("").split('&') {
        if segment.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = segment.split_once('=').unwrap_or((segment, ""));
        let Ok(key) = decode_form_component(raw_key) else {
            continue;
        };
        if !matches!(key.as_str(), "limit" | "cursor" | "status" | "direction") {
            continue;
        }
        match decode_form_component(raw_val) {
            Ok(val) => match key.as_str() {
                "limit" => limit = Some(val),
                "cursor" => cursor = Some(val),
                "status" => status = Some(val),
                "direction" => direction = Some(val),
                _ => {}
            },
            Err(()) => decode_errors.push(FieldError {
                field: key,
                code: "invalid".to_owned(),
                message: "Use a valid query value.".to_owned(),
            }),
        }
    }

    if !decode_errors.is_empty() {
        return Err(ContactsError::Invalid(decode_errors));
    }

    parse_list_query(
        limit.as_deref(),
        cursor.as_deref(),
        status.as_deref(),
        direction.as_deref(),
    )
}

fn decode_form_component(raw: &str) -> Result<String, ()> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while let Some(&b) = bytes.get(idx) {
        match b {
            b'+' => {
                out.push(b' ');
                idx += 1;
            }
            b'%' => {
                let hi = bytes.get(idx + 1).copied().and_then(hex_val).ok_or(())?;
                let lo = bytes.get(idx + 2).copied().and_then(hex_val).ok_or(())?;
                out.push((hi << 4) | lo);
                idx += 3;
            }
            _ => {
                out.push(b);
                idx += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn request_debug_redacts_email() {
        let req = CreateExternalContactRequest {
            email: "ada@example.test".to_owned(),
        };
        let rendered = format!("{req:?}");
        assert!(!rendered.contains("ada@example.test"), "{rendered}");
    }

    #[test]
    fn contact_id_parser_validates_format() {
        let raw = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
        assert!(ContactId::parse("id", raw).is_ok());
        let err = ContactId::parse("id", "not-a-uuid").unwrap_err();
        match err {
            ContactsError::Invalid(fields) => assert_eq!(fields[0].field, "id"),
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn query_parser_decodes_and_validates() {
        let query =
            parse_query_params(Some("limit=25&status=accepted&direction=incoming")).unwrap();
        assert_eq!(query.page.limit, 25);
        assert_eq!(query.status, Some(ContactStatus::Accepted));
        assert_eq!(query.direction, Some(ContactDirection::Incoming));

        assert!(parse_query_params(None).is_ok());

        let bad_percent = parse_query_params(Some("status=%ZZ")).unwrap_err();
        match bad_percent {
            ContactsError::Invalid(fields) => assert_eq!(fields[0].field, "status"),
            other => panic!("expected Invalid, got {other:?}"),
        }

        let bad_enum = parse_query_params(Some("status=friends&direction=sideways")).unwrap_err();
        match bad_enum {
            ContactsError::Invalid(fields) => {
                let names: Vec<&str> = fields.iter().map(|f| f.field.as_str()).collect();
                assert_eq!(names, ["status", "direction"]);
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }
}
