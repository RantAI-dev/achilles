//! Wire DTOs and filter models for Work items, links, collaboration, and saved views.
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Preserves the difference between an omitted field (`None`) and an explicit `null` (`Some(None)`).
pub fn deserialize_present<'de, T, D>(deserializer: D) -> std::result::Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

fn default_priority() -> String {
    "medium".to_owned()
}

fn default_sort() -> String {
    "dueOn".to_owned()
}

fn default_layout() -> String {
    "list".to_owned()
}

/// Request body to create a new work item. `projectId: null` explicitly creates an unscoped item.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewWorkItem {
    pub title: String,
    pub type_key: String,
    pub project_id: Option<String>,
    pub team_id: Option<String>,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub assignee_id: Option<String>,
    #[serde(default = "default_priority")]
    pub priority: String,
    pub start_on: Option<String>,
    pub due_on: Option<String>,
    #[serde(default)]
    pub publish_on: Option<String>,
    #[serde(default)]
    pub product_ids: Vec<String>,
    #[serde(default)]
    pub feature_ids: Vec<String>,
    #[serde(default)]
    #[schema(value_type = HashMap<String, Value>)]
    pub field_values: Map<String, Value>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub acceptance: String,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub checklist: Vec<String>,
    #[serde(default)]
    pub image_blob_ids: Vec<String>,
}

/// Allowed field updates in `PATCH /v1/work-items/{itemId}` and `POST /v1/work-items/bulk-edit`.
#[derive(Debug, Default, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkItemChanges {
    pub title: Option<String>,
    pub description: Option<String>,
    pub acceptance: Option<String>,
    pub priority: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub assignee_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub team_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub start_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub due_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub publish_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub published_at: Option<Option<String>>,
    pub labels: Option<Vec<String>>,
    #[schema(value_type = Option<HashMap<String, Value>>, required = false)]
    pub field_values: Option<Map<String, Value>>,
    pub is_archived: Option<bool>,
}

impl WorkItemChanges {
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.description.is_none()
            && self.acceptance.is_none()
            && self.priority.is_none()
            && self.assignee_id.is_none()
            && self.team_id.is_none()
            && self.start_on.is_none()
            && self.due_on.is_none()
            && self.publish_on.is_none()
            && self.published_at.is_none()
            && self.labels.is_none()
            && self.field_values.is_none()
            && self.is_archived.is_none()
    }
}

/// Request body to patch an existing work item with optimistic locking.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchWorkItem {
    pub expected_version: i64,
    pub changes: WorkItemChanges,
}

/// Request body to move an item across project/team context while preserving its immutable key.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MoveWorkItem {
    pub expected_version: i64,
    pub project_id: Option<String>,
    pub team_id: Option<String>,
}

/// Request body to attach, change, or clear an item's parent within the same project scope.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReparentWorkItem {
    pub expected_version: i64,
    pub parent_id: Option<String>,
}

/// Request body to transition an item's workflow category.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransitionWorkItem {
    pub expected_version: i64,
    pub category: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Request body to replace direct product, feature, dependency, related, and duplicate links.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplaceWorkLinks {
    pub expected_version: i64,
    pub product_ids: Vec<String>,
    pub feature_ids: Vec<String>,
    pub blocked_by_ids: Vec<String>,
    pub related_ids: Vec<String>,
    pub duplicate_of_id: Option<String>,
}

/// One target item and its expected version inside a bulk edit request.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BulkEditTarget {
    pub id: String,
    pub expected_version: i64,
}

/// Atomic batch update across multiple work items.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BulkEditWorkItems {
    pub targets: Vec<BulkEditTarget>,
    pub changes: WorkItemChanges,
}

/// Result of an atomic bulk edit.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BulkEditResult {
    pub items: Vec<WorkItemSummary>,
}

/// Summary row returned in `GET /v1/work-items` and bulk edit responses.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facets: Option<super::facets::WorkFacets>,
    pub id: String,
    pub key: String,
    pub title: String,
    pub type_key: String,
    pub category: String,
    pub priority: String,
    pub project_id: Option<String>,
    pub team_id: Option<String>,
    pub parent_id: Option<String>,
    pub assignee_id: Option<String>,
    pub reporter_id: String,
    pub start_on: Option<String>,
    pub due_on: Option<String>,
    pub publish_on: Option<String>,
    pub published_at: Option<String>,
    pub labels: Vec<String>,
    pub is_archived: bool,
    pub is_blocked: bool,
    pub has_restricted_blockers: bool,
    pub child_done_count: i64,
    pub child_total_count: i64,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Effective caller capabilities on a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemCapabilities {
    pub can_edit: bool,
    pub can_move: bool,
    pub can_reparent: bool,
    pub can_transition: bool,
    pub can_manage_links: bool,
    pub can_comment: bool,
    pub can_promote_checklist: bool,
}

/// Visible reasons why an item contributes to a product (`direct`, `feature`, `project`).
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProductContribution {
    pub product_id: String,
    pub reasons: Vec<String>,
}

/// One checklist entry inside a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistEntry {
    pub id: String,
    pub item_id: String,
    pub position: i32,
    pub text: String,
    pub is_done: bool,
    pub promoted_item_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Full work item detail returned on `GET /v1/work-items/{itemId}` and item mutations.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemDetail {
    pub id: String,
    pub key: String,
    pub title: String,
    pub description: String,
    pub acceptance: String,
    pub type_key: String,
    pub category: String,
    pub priority: String,
    pub project_id: Option<String>,
    pub team_id: Option<String>,
    pub parent_id: Option<String>,
    pub assignee_id: Option<String>,
    pub reporter_id: String,
    pub start_on: Option<String>,
    pub due_on: Option<String>,
    pub publish_on: Option<String>,
    pub published_at: Option<String>,
    pub labels: Vec<String>,
    #[schema(value_type = HashMap<String, Value>)]
    pub field_values: Map<String, Value>,
    pub is_archived: bool,
    pub is_blocked: bool,
    pub has_restricted_blockers: bool,
    pub child_done_count: i64,
    pub child_total_count: i64,
    pub product_ids: Vec<String>,
    pub feature_ids: Vec<String>,
    pub blocked_by_ids: Vec<String>,
    pub blocking_ids: Vec<String>,
    pub related_ids: Vec<String>,
    pub duplicate_of_id: Option<String>,
    pub child_ids: Vec<String>,
    pub watcher_ids: Vec<String>,
    pub checklist: Vec<ChecklistEntry>,
    pub product_contributions: Vec<ProductContribution>,
    pub capabilities: WorkItemCapabilities,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Request body to add a checklist entry to a work item.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewChecklistEntry {
    pub expected_version: i64,
    pub text: String,
}

/// Request body to edit an unpromoted checklist entry.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchChecklistEntry {
    pub expected_version: i64,
    pub text: Option<String>,
    pub is_done: Option<bool>,
}

/// Optional request body when promoting a checklist entry to a child Task.
#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromoteChecklistRequest {
    #[serde(default)]
    pub expected_version: Option<i64>,
}

/// Request body to post a comment on a work item.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewWorkComment {
    pub body: String,
    #[serde(default)]
    pub reply_to_id: Option<String>,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    #[serde(default)]
    pub mention_ids: Vec<String>,
}

/// One threaded comment on a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkComment {
    pub id: String,
    pub item_id: String,
    pub actor_id: String,
    pub reply_to_id: Option<String>,
    pub body: String,
    pub attachment_ids: Vec<String>,
    pub mention_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Request body to replace the watcher set on a work item.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplaceWatchers {
    pub user_ids: Vec<String>,
}

/// Current watcher set on a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkWatchers {
    pub item_id: String,
    pub user_ids: Vec<String>,
}

/// One append-only history event on a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkHistoryEntry {
    pub id: String,
    pub item_id: String,
    pub actor_id: String,
    pub event: String,
    pub version: i64,
    pub reason: Option<String>,
    pub comment_id: Option<String>,
    pub created_at: String,
}

/// Request body to create a saved work view.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewWorkView {
    pub name: String,
    #[serde(default)]
    #[schema(value_type = HashMap<String, Value>)]
    pub filters: Map<String, Value>,
    #[serde(default = "default_sort")]
    pub sort: String,
    #[serde(default = "default_layout")]
    pub layout: String,
    #[serde(default)]
    pub group_by: Option<String>,
    #[serde(default)]
    pub columns: Vec<String>,
}

/// Request body to update a saved work view.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchWorkView {
    pub expected_version: i64,
    pub name: Option<String>,
    #[schema(value_type = Option<HashMap<String, Value>>, required = false)]
    pub filters: Option<Map<String, Value>>,
    pub sort: Option<String>,
    pub layout: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub group_by: Option<Option<String>>,
    pub columns: Option<Vec<String>>,
}

/// A saved work view owned by a member.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SavedWorkView {
    pub id: String,
    pub owner_id: String,
    pub name: String,
    #[schema(value_type = HashMap<String, Value>)]
    pub filters: Map<String, Value>,
    pub sort: String,
    pub layout: String,
    pub group_by: Option<String>,
    pub columns: Vec<String>,
    pub schema_version: i32,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Global focus pair parsed from `focusKind` and `focusId`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum FocusFilter {
    Product(Uuid),
    Project(Uuid),
}

/// Archive visibility filter for `GET /v1/work-items`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub enum ArchiveFilter {
    #[default]
    Exclude,
    Include,
    Only,
}

/// Supported sort keys for `GET /v1/work-items`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub enum SortField {
    #[default]
    DueOn,
    CreatedAt,
    UpdatedAt,
    Priority,
    Title,
    Key,
    Rank,
    Id,
}

/// Sort specification with direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct WorkItemSort {
    pub field: SortField,
    pub descending: bool,
}

/// Parsed and validated query parameters for `GET /v1/work-items`.
#[derive(Debug, Default, Clone)]
pub struct WorkItemsFilter {
    pub q: Option<String>,
    pub focus: Option<FocusFilter>,
    pub project_ids: Vec<Uuid>,
    pub product_ids: Vec<Uuid>,
    pub feature_ids: Vec<Uuid>,
    pub team_ids: Vec<Uuid>,
    pub assignee_ids: Vec<Uuid>,
    pub type_keys: Vec<String>,
    pub categories: Vec<String>,
    pub priorities: Vec<String>,
    pub sprint_ids: Vec<Uuid>,
    pub sources: Vec<String>,
    pub labels: Vec<String>,
    pub due_from_on: Option<String>,
    pub due_to_on: Option<String>,
    pub is_blocked: Option<bool>,
    pub is_unassigned: Option<bool>,
    pub is_unassigned_to_project: Option<bool>,
    pub is_unassigned_to_team: Option<bool>,
    pub archive: ArchiveFilter,
    pub sort: WorkItemSort,
    pub limit: i64,
    pub cursor: Option<String>,
}
