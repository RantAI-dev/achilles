//! Teams and their rosters under `/v1/teams*`.

use achilles_calendar::PgTeamEventsRemoval;
use achilles_contacts::appearance::AppearancePatch;
use achilles_contacts::teams::{
    CreateTeam, Team, TeamMember, TeamService, UpdateTeam, parse_path_uuid,
};
use achilles_core::error::ApiError;
use achilles_core::idempotency::extract_idempotency_header;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::{OrgCaller, OrgState};
use crate::middleware::ErrorEnvelope;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_teams,
        create_team,
        get_team,
        update_team,
        delete_team,
        list_team_members,
        add_team_member,
        remove_team_member,
    ),
    components(schemas(
        CreateTeamRequest,
        PatchTeamRequest,
        AddTeamMemberRequest,
        TeamResponse,
        TeamPageResponse,
        TeamMemberResponse,
        TeamMemberPageResponse,
    ))
)]
pub(crate) struct TeamsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/teams", get(list_teams).post(create_team))
        .route(
            "/v1/teams/{teamId}",
            get(get_team).patch(update_team).delete(delete_team),
        )
        .route(
            "/v1/teams/{teamId}/members",
            get(list_team_members).post(add_team_member),
        )
        .route(
            "/v1/teams/{teamId}/members/{userId}",
            axum::routing::delete(remove_team_member),
        )
}

/// Request body to create a team.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateTeamRequest {
    pub handle: String,
    pub name: String,
    pub description: Option<String>,
    pub lead_id: String,
    pub member_ids: Option<Vec<String>>,
    pub auto_space: Option<bool>,
    /// An icon name or one emoji.
    pub icon: Option<String>,
    pub color: Option<String>,
}

/// Request body to update a team. Explicit `null` is rejected with `400` on every
/// field except `defaultSpaceId`, `icon` and `color`, where it clears the value.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchTeamRequest {
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = String, required = false)]
    pub handle: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = String, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = String, required = false)]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = String, required = false)]
    pub lead_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = bool, required = false)]
    pub auto_space: Option<Option<bool>>,
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(required = false)]
    pub default_space_id: Option<Option<String>>,
    /// An icon name or one emoji; `null` goes back to the automatic icon.
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = Option<String>, required = false)]
    pub icon: Option<Option<String>>,
    /// `null` goes back to the automatic color.
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = Option<String>, required = false)]
    pub color: Option<Option<String>>,
}

/// Request body to add a member to a team.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AddTeamMemberRequest {
    pub user_id: String,
}

/// A team in the caller's organization.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TeamResponse {
    pub id: String,
    pub handle: String,
    pub name: String,
    pub description: String,
    pub lead_id: String,
    pub auto_space: bool,
    pub default_space_id: Option<String>,
    pub member_count: i64,
    /// An icon name or one emoji; absent while nobody picked one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// `blue`, `purple`, `teal`, `green`, `yellow`, `orange`, `red`, `pink` or `gray`; absent while
    /// nobody picked one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Team> for TeamResponse {
    fn from(team: Team) -> Self {
        let (icon, color) = team.appearance.into_parts();
        Self {
            id: team.id.to_string(),
            handle: team.handle,
            name: team.name,
            description: team.description,
            lead_id: team.lead_id.to_string(),
            auto_space: team.auto_space,
            default_space_id: team.default_space_id.map(|id| id.to_string()),
            member_count: team.member_count,
            icon,
            color,
            created_at: team.created_at,
            updated_at: team.updated_at,
        }
    }
}

/// A page of teams.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TeamPageResponse {
    pub data: Vec<TeamResponse>,
    pub next_cursor: Option<String>,
}

/// One active or invited member of a team's roster.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TeamMemberResponse {
    pub user_id: String,
    pub display_name: String,
    pub email: String,
    pub is_lead: bool,
    pub added_at: String,
}

impl From<TeamMember> for TeamMemberResponse {
    fn from(member: TeamMember) -> Self {
        Self {
            user_id: member.user_id.to_string(),
            display_name: member.display_name,
            email: member.email,
            is_lead: member.is_lead,
            added_at: member.added_at,
        }
    }
}

/// A page of team members.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TeamMemberPageResponse {
    pub data: Vec<TeamMemberResponse>,
    pub next_cursor: Option<String>,
}

/// Lists teams in the caller's organization.
#[utoipa::path(
    get,
    path = "/v1/teams",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Teams in the organization", body = TeamPageResponse),
        (status = 400, description = "Invalid pagination parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view teams", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_teams(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let (limit, cursor) = page_query(uri.query());
    match service(&state)
        .list(&caller, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(TeamPageResponse {
                data: page.data.into_iter().map(TeamResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a team and its initial roster in the caller's organization.
#[utoipa::path(
    post,
    path = "/v1/teams",
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys.. Repeating a key with the same request returns the first team"),
    ),
    request_body = CreateTeamRequest,
    responses(
        (status = 201, description = "Team created", body = TeamResponse),
        (status = 400, description = "Invalid team fields or ineligible lead/member", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can create teams", body = ErrorEnvelope),
        (status = 409, description = "Handle is already taken in this organization, or Idempotency-Key reused with a different request", body = ErrorEnvelope),
        (status = 404, description = "Created event/team was deleted before idempotent replay", body = ErrorEnvelope),
        (status = 503, description = "Commit outcome unknown or storage temporarily unavailable; safe to retry with the same Idempotency-Key", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_team(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    Json(request): Json<CreateTeamRequest>,
) -> Response {
    let appearance = AppearancePatch::picked(request.icon, request.color);
    let input = CreateTeam {
        handle: request.handle,
        name: request.name,
        description: request.description.unwrap_or_default(),
        lead_id: request.lead_id,
        member_ids: request.member_ids.unwrap_or_default(),
        auto_space: request.auto_space.unwrap_or(false),
    };
    let idempotency_header = extract_idempotency_header(&headers);
    match service(&state)
        .create_with_appearance(&caller, input, &appearance, idempotency_header)
        .await
    {
        Ok(team) => (StatusCode::CREATED, Json(TeamResponse::from(team))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns one team in the caller's organization.
#[utoipa::path(
    get,
    path = "/v1/teams/{teamId}",
    params(("teamId" = String, Path, description = "Team id")),
    responses(
        (status = 200, description = "Team details", body = TeamResponse),
        (status = 400, description = "Invalid team id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view teams", body = ErrorEnvelope),
        (status = 404, description = "Team not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_team(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_team_id): Path<String>,
) -> Response {
    let team_id = match parse_path_uuid("teamId", &raw_team_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match service(&state).get(&caller, team_id).await {
        Ok(team) => (StatusCode::OK, Json(TeamResponse::from(team))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Updates a team's metadata or lead.
#[utoipa::path(
    patch,
    path = "/v1/teams/{teamId}",
    params(("teamId" = String, Path, description = "Team id")),
    request_body = PatchTeamRequest,
    responses(
        (status = 200, description = "Updated team", body = TeamResponse),
        (status = 400, description = "Invalid fields or null on non-null field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can update teams", body = ErrorEnvelope),
        (status = 404, description = "Team not found", body = ErrorEnvelope),
        (status = 409, description = "Handle is already taken in this organization", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_team(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_team_id): Path<String>,
    Json(request): Json<PatchTeamRequest>,
) -> Response {
    let team_id = match parse_path_uuid("teamId", &raw_team_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let input = UpdateTeam {
        handle: request.handle,
        name: request.name,
        description: request.description,
        lead_id: request.lead_id,
        auto_space: request.auto_space,
        default_space_id: request.default_space_id,
        appearance: AppearancePatch {
            icon: request.icon,
            color: request.color,
        },
    };
    match service(&state).update(&caller, team_id, input).await {
        Ok(team) => (StatusCode::OK, Json(TeamResponse::from(team))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Deletes a team, its roster, and its permission tuples.
#[utoipa::path(
    delete,
    path = "/v1/teams/{teamId}",
    params(("teamId" = String, Path, description = "Team id")),
    responses(
        (status = 204, description = "Team deleted"),
        (status = 400, description = "Invalid team id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can delete teams", body = ErrorEnvelope),
        (status = 404, description = "Team not found", body = ErrorEnvelope),
        (status = 409, description = "Team still has open Work requests or pending approvals", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_team(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_team_id): Path<String>,
) -> Response {
    let team_id = match parse_path_uuid("teamId", &raw_team_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match service(&state)
        .delete(&caller, team_id, &PgTeamEventsRemoval::new())
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists active and invited members of a team.
#[utoipa::path(
    get,
    path = "/v1/teams/{teamId}/members",
    params(
        ("teamId" = String, Path, description = "Team id"),
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Team roster", body = TeamMemberPageResponse),
        (status = 400, description = "Invalid team id or pagination parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view team rosters", body = ErrorEnvelope),
        (status = 404, description = "Team not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_team_members(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_team_id): Path<String>,
    uri: Uri,
) -> Response {
    let team_id = match parse_path_uuid("teamId", &raw_team_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let (limit, cursor) = page_query(uri.query());
    match service(&state)
        .list_members(&caller, team_id, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(TeamMemberPageResponse {
                data: page
                    .data
                    .into_iter()
                    .map(TeamMemberResponse::from)
                    .collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Adds a member to a team.
#[utoipa::path(
    post,
    path = "/v1/teams/{teamId}/members",
    params(("teamId" = String, Path, description = "Team id")),
    request_body = AddTeamMemberRequest,
    responses(
        (status = 201, description = "Member added to team", body = TeamMemberResponse),
        (status = 400, description = "Invalid id or ineligible user", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not an org admin or this team's lead", body = ErrorEnvelope),
        (status = 404, description = "Team not found", body = ErrorEnvelope),
        (status = 409, description = "User is already a member of this team", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_team_member(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_team_id): Path<String>,
    Json(request): Json<AddTeamMemberRequest>,
) -> Response {
    let team_id = match parse_path_uuid("teamId", &raw_team_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match service(&state)
        .add_member(&caller, team_id, &request.user_id)
        .await
    {
        Ok(member) => (StatusCode::CREATED, Json(TeamMemberResponse::from(member))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes a member from a team.
#[utoipa::path(
    delete,
    path = "/v1/teams/{teamId}/members/{userId}",
    params(
        ("teamId" = String, Path, description = "Team id"),
        ("userId" = String, Path, description = "User id"),
    ),
    responses(
        (status = 204, description = "Member removed from team"),
        (status = 400, description = "Invalid team or user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not an org admin or this team's lead", body = ErrorEnvelope),
        (status = 404, description = "Team or roster membership not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot remove the current team lead", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_team_member(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_team_id, raw_user_id)): Path<(String, String)>,
) -> Response {
    let team_id = match parse_path_uuid("teamId", &raw_team_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match service(&state)
        .remove_member(&caller, team_id, user_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn service(state: &OrgState) -> TeamService {
    state.team_service()
}

/// Extracts raw `limit` and `cursor` values from a URL query string without requiring `axum/query`.
pub(super) fn page_query(query: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(query) = query else {
        return (None, None);
    };
    let mut limit = None;
    let mut cursor = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        if key == "limit" {
            limit = Some(decode_query_value(value));
        } else if key == "cursor" {
            cursor = Some(decode_query_value(value));
        }
    }
    (limit, cursor)
}

/// Percent-decodes a query value; invalid `%` sequences are kept verbatim so `PageRequest::parse`
/// reports a field error on that parameter.
fn decode_query_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'+' {
            out.push(b' ');
            i += 1;
        } else if b == b'%'
            && let (Some(&hi), Some(&lo)) = (bytes.get(i + 1), bytes.get(i + 2))
            && let (Some(hi), Some(lo)) = (hex_val(hi), hex_val(lo))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Preserves the difference between an omitted field (`None`) and an explicit `null` (`Some(None)`).
fn deserialize_nullable_field<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn patch_request_distinguishes_omitted_null_and_value() {
        let empty: PatchTeamRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(empty.handle, None);
        assert_eq!(empty.name, None);
        assert_eq!(empty.description, None);
        assert_eq!(empty.lead_id, None);
        assert_eq!(empty.auto_space, None);

        let nulls: PatchTeamRequest = serde_json::from_str(
            r#"{"handle":null,"name":null,"description":null,"leadId":null,"autoSpace":null}"#,
        )
        .unwrap();
        assert_eq!(nulls.handle, Some(None));
        assert_eq!(nulls.name, Some(None));
        assert_eq!(nulls.description, Some(None));
        assert_eq!(nulls.lead_id, Some(None));
        assert_eq!(nulls.auto_space, Some(None));

        let id = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
        let values: PatchTeamRequest = serde_json::from_str(&format!(
            r#"{{"handle":"core","name":"Core","description":"Ops","leadId":"{id}","autoSpace":true}}"#
        ))
        .unwrap();
        assert_eq!(values.handle, Some(Some("core".to_owned())));
        assert_eq!(values.name, Some(Some("Core".to_owned())));
        assert_eq!(values.description, Some(Some("Ops".to_owned())));
        assert_eq!(values.lead_id, Some(Some(id.to_owned())));
        assert_eq!(values.auto_space, Some(Some(true)));
    }

    #[test]
    fn request_types_reject_unknown_fields() {
        assert!(serde_json::from_str::<PatchTeamRequest>(r#"{"extra":1}"#).is_err());
        let id = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
        assert!(
            serde_json::from_str::<CreateTeamRequest>(&format!(
                r#"{{"handle":"a","name":"A","leadId":"{id}","extra":1}}"#
            ))
            .is_err()
        );
        assert!(
            serde_json::from_str::<AddTeamMemberRequest>(&format!(
                r#"{{"userId":"{id}","extra":1}}"#
            ))
            .is_err()
        );
    }

    #[test]
    fn page_query_parses_and_preserves_bad_percent_escapes() {
        assert_eq!(page_query(None), (None, None));
        assert_eq!(
            page_query(Some("limit=25&cursor=abc%2D123")),
            (Some("25".to_owned()), Some("abc-123".to_owned()))
        );
        assert_eq!(
            page_query(Some("cursor=%%%")),
            (None, Some("%%%".to_owned()))
        );
    }
}
