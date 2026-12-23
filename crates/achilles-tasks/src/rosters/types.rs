//! Wire DTOs for Work v7 team rosters, contributors, settings, contexts, roles, and pins.
use serde::{Deserialize, Serialize};

/// One local participant input when linking or updating a team in a project or product.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamParticipantInput {
    pub user_id: String,
    pub role_label: String,
}

/// One active local participant returned on a team link.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamParticipant {
    pub user_id: String,
    pub role_label: String,
}

/// Request body to link an existing People team to a project or product.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTeamLink {
    pub team_id: String,
    pub responsibility: String,
    pub contact_id: String,
    pub participants: Vec<TeamParticipantInput>,
}

/// Request body to replace local participation fields on an active team link.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateTeamLink {
    pub team_id: Option<String>,
    pub responsibility: String,
    pub contact_id: String,
    pub participants: Vec<TeamParticipantInput>,
    pub expected_version: i64,
}

/// One active team link returned by create and update operations.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamLink {
    pub id: String,
    pub team_id: String,
    pub team_name: String,
    pub team_handle: String,
    pub responsibility: String,
    pub contact_id: Option<String>,
    pub has_missing_contact: bool,
    pub participants: Vec<TeamParticipant>,
    pub my_role_label: Option<String>,
    pub open_count: i64,
    pub version: i64,
    pub can_manage_participation: bool,
    pub can_manage_members: bool,
}

/// One row returned by `GET /v1/{projects|products}/{id}/teams` (either linked or `source=workOnly`).
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamRosterRow {
    pub id: Option<String>,
    pub team_id: String,
    pub team_name: String,
    pub team_handle: String,
    pub is_linked: bool,
    pub responsibility: String,
    pub contact_id: Option<String>,
    pub has_missing_contact: bool,
    pub participants: Vec<TeamParticipant>,
    pub my_role_label: Option<String>,
    pub open_count: i64,
    pub version: Option<i64>,
    pub can_manage_participation: bool,
    pub can_manage_members: bool,
}

/// Query parameters for `GET /v1/{projects|products}/{id}/teams`.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct TeamRosterQuery {
    pub source: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

/// Query parameter carrying the optimistic concurrency version on DELETE operations.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct ExpectedVersionQuery {
    pub expected_version: Option<i64>,
}

/// Request body to add a direct individual contributor to a project or product.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateContributor {
    pub user_id: String,
    pub role_label: String,
}

/// Request body to update a direct contributor's local role label.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateContributor {
    pub role_label: String,
    pub expected_version: i64,
}

/// One active direct contributor on a project or product.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContributorRow {
    pub id: String,
    pub user_id: String,
    pub display_name: String,
    pub role_label: String,
    pub version: i64,
    pub can_manage_participation: bool,
}

/// Four workflow stage labels for a team's default Task workflow.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamStageLabels {
    pub todo: String,
    pub in_progress: String,
    pub in_review: String,
    pub done: String,
}

/// Work workflow settings for a canonical People team.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSettings {
    pub team_id: String,
    pub template: String,
    pub default_view: String,
    pub default_type_id: String,
    pub stages: TeamStageLabels,
    pub version: i64,
}

/// Request body to update a team's Work workflow settings.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateTeamSettings {
    pub template: String,
    pub default_view: String,
    pub default_type_id: Option<String>,
    pub stages: Option<TeamStageLabels>,
    pub expected_version: i64,
}

/// Query parameters for `GET /v1/work-teams`.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct WorkTeamsQuery {
    pub mine: Option<bool>,
    pub project_id: Option<String>,
    pub product_id: Option<String>,
    pub q: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

/// One People team enriched with caller-visible Work counts, pin status, settings, and capabilities.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkTeamSummary {
    pub id: String,
    pub handle: String,
    pub name: String,
    pub description: String,
    pub lead_id: String,
    pub member_count: i64,
    pub context_count: i64,
    pub open_count: i64,
    pub is_member: bool,
    pub is_pinned: bool,
    pub settings: TeamSettings,
    pub can_manage_members: bool,
    pub can_manage_workflow: bool,
}

/// One visible context (project or product) linked to a team.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamContextRow {
    pub id: String,
    pub context_type: String,
    pub context_id: String,
    pub name: String,
    pub key: Option<String>,
    pub team_id: String,
    pub responsibility: String,
    pub contact_id: Option<String>,
    pub has_missing_contact: bool,
    pub participant_count: i64,
    pub my_role_label: Option<String>,
    pub open_count: i64,
    pub is_archived: bool,
    pub version: i64,
    pub can_manage_participation: bool,
}

/// One visible role (via team or individual contributor) on a person's Work profile.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonRoleRow {
    pub id: String,
    pub context_type: String,
    pub context_id: String,
    pub name: String,
    pub team_id: Option<String>,
    pub team_name: Option<String>,
    pub role_label: String,
    pub responsibility: Option<String>,
    pub is_individual: bool,
}

/// Canonical People team payload inside `POST /v1/work-teams`.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTeamSpec {
    pub name: String,
    pub handle: String,
    pub description: Option<String>,
    pub lead_id: String,
    pub member_ids: Vec<String>,
    pub auto_space: bool,
    /// An icon name or one emoji. Left out of the retry hash while absent, so older keys still replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// Initial Work workflow settings inside `POST /v1/work-teams`.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTeamSettingsInput {
    pub template: String,
    pub default_view: String,
    pub default_type_id: Option<String>,
    pub stages: Option<TeamStageLabels>,
}

/// Optional initial project or product context link inside `POST /v1/work-teams`.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTeamInitialContext {
    pub kind: String,
    pub id: String,
    pub responsibility: Option<String>,
    pub lead_role_label: Option<String>,
}

/// Optional initial work item assignment inside `POST /v1/work-teams`.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTeamInitialAssignment {
    pub item_id: String,
    pub expected_version: i64,
}

/// Composite atomic create command from Work (`POST /v1/work-teams`).
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkTeamRequest {
    pub team: WorkTeamSpec,
    pub settings: WorkTeamSettingsInput,
    pub context: Option<WorkTeamInitialContext>,
    pub assignment: Option<WorkTeamInitialAssignment>,
}

/// Result of `POST /v1/work-teams`.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorkTeam {
    pub team_id: String,
    pub link_id: Option<String>,
    pub item_id: Option<String>,
    pub settings: TeamSettings,
}
